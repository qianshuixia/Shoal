import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import type {
  AgentKind,
  BotRole,
  ChatRoom,
  CliToolInfo,
  Project,
  QuotaInfo,
  RoomCheckpoint,
  RoomDiagnostics,
  RoomGuardConfig,
  RoomMessage,
  SessionActivity,
  SessionContext,
  SessionInfo,
  SessionStreamState,
  StreamBlock,
} from '../../shared/protocol.ts';
import { agentLabel, quotaVendorOf } from '../../shared/protocol.ts';
import { AgentIcon } from './agentIcons.tsx';
import { projectPrivacyAttr } from './privacy.ts';
import { RoleAvatarGlyph, RoleRegistry } from './RoleRegistry.tsx';
import { RoomTerminalPane, type RoomTerminalMemberOption } from './RoomTerminalPane.tsx';
import { StreamMarkdown } from './StreamMarkdown.tsx';
import { LiveTail } from './stream/LiveTail.tsx';
import { StepBlockView, StepGroup } from './stream/StepGroup.tsx';
import type { StepBlock } from './stream/steps.ts';
import { focusOnly } from './terms.ts';
import { fmtPct, fmtTokens } from './util.ts';
import { watchStream } from './ws.ts';

function isStrictReadOnlyClient(role: BotRole): boolean {
  return role.readOnly && (role.agent === 'claude' || role.agent === 'codex' || role.agent === 'fake');
}

function fmtClock(ms: number): string {
  return new Date(ms).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function fmtDurationMs(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m${s}s`;
}

function highestActiveQuotaPct(quota: QuotaInfo | null | undefined, now: number): number | null {
  if (!quota?.windows?.length) return null;
  let max: number | null = null;
  for (const w of quota.windows) {
    if (w.resetsAt && w.resetsAt <= now) continue;
    if (max === null || w.usedPercent > max) max = w.usedPercent;
  }
  return max;
}

// Lightweight client-side mention preview matching server parseRoomMentions rules
function previewMentions(text: string, roles: BotRole[], memberIds: string[]): string[] {
  const allowed = new Set(memberIds);
  const list = roles.filter((r) => allowed.has(r.id));
  if (!text || !list.length) return [];
  const cleaned = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]+`/g, ' ')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, ' ');
  const cands: Array<{ token: string; ids: string[] }> = [];
  const roIds = list.filter((r) => r.readOnly).map((r) => r.id);
  if (roIds.length) {
    cands.push({ token: '全体只读', ids: roIds });
    cands.push({ token: '所有只读', ids: roIds });
  }
  for (const r of list) {
    cands.push({ token: r.name, ids: [r.id] });
    if (r.id.toLowerCase() !== r.name.toLowerCase()) cands.push({ token: r.id, ids: [r.id] });
  }
  cands.sort((a, b) => b.token.length - a.token.length);
  const found: Array<{ idx: number; ids: string[] }> = [];
  const spans: Array<[number, number]> = [];
  for (const c of cands) {
    const esc = c.token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const asciiTail = /[A-Za-z0-9_-]$/.test(c.token);
    const re = new RegExp(`(^|[^A-Za-z0-9_.+-])@${esc}${asciiTail ? '(?![A-Za-z0-9_-])' : ''}`, 'gi');
    for (const m of cleaned.matchAll(re)) {
      const s = (m.index ?? 0) + m[1].length;
      const e = s + 1 + c.token.length;
      if (spans.some(([a, b]) => s < b && e > a)) continue;
      spans.push([s, e]);
      found.push({ idx: s, ids: c.ids });
    }
  }
  found.sort((a, b) => a.idx - b.idx);
  const out: string[] = [];
  for (const f of found) for (const id of f.ids) if (!out.includes(id)) out.push(id);
  return out;
}

function renderHumanTextWithMentions(text: string, roles: BotRole[]) {
  if (!roles.length) return text;
  const names = [...roles.map((r) => r.name), '全体只读', '所有只读'].sort((a, b) => b.length - a.length);
  const mentionRe = new RegExp(`(^|[^A-Za-z0-9_.+-])(@(?:${names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')}))`, 'g');
  // Preserve fenced code blocks, inline code, and email addresses unhighlighted
  const spanRe = /(```[\s\S]*?```|`[^`\n]+`|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;
  const segments = text.split(spanRe);
  const out: ReactNode[] = [];
  let keyIdx = 0;
  for (let s = 0; s < segments.length; s++) {
    const seg = segments[s];
    if (!seg) continue;
    if (s % 2 === 1) {
      out.push(<span key={`raw-${keyIdx++}`}>{seg}</span>);
      continue;
    }
    let last = 0;
    for (const m of seg.matchAll(mentionRe)) {
      const prefix = m[1] ?? '';
      const chip = m[2] ?? '';
      const start = (m.index ?? 0) + prefix.length;
      if (start > last) out.push(<span key={`txt-${keyIdx++}`}>{seg.slice(last, start)}</span>);
      out.push(<span key={`chip-${keyIdx++}`} className="room-mention-chip">{chip}</span>);
      last = start + chip.length;
    }
    if (last < seg.length) out.push(<span key={`tail-${keyIdx++}`}>{seg.slice(last)}</span>);
  }
  return out;
}

interface RoomMessageRowProps {
  msg: RoomMessage;
  role?: BotRole;
  roles: BotRole[];
  cpsHere: RoomCheckpoint[];
  expandedCheckpoints: Record<string, boolean>;
  cliTools?: CliToolInfo[];
  projectPath?: string;
  privacy: boolean;
  embeddedSessionId?: string;
  onToggleCheckpoint(id: string): void;
  onOpenTerminal(sessionId: string, roleId?: string): void;
  onOpenUsageDetail(taskId: string): void;
  onTriggerSuggested(roleId: string, note: string | undefined, sourceMessageId: string): void;
}

const RoomMessageRow = memo(function RoomMessageRow({
  msg,
  role,
  roles,
  cpsHere,
  expandedCheckpoints,
  cliTools,
  projectPath,
  privacy,
  embeddedSessionId,
  onToggleCheckpoint,
  onOpenTerminal,
  onOpenUsageDetail,
  onTriggerSuggested,
}: RoomMessageRowProps) {
  const snap = msg.roleSnapshot;
  const displayAgent = snap?.agent ?? role?.agent;
  const displayModel = snap ? snap.model : role?.model;
  const displayEffort = snap ? snap.reasoningEffort : role?.reasoningEffort;
  const displayReadOnly = snap ? snap.readOnly : role?.readOnly;

  return (
    <div className="room-msg-wrap">
      {msg.senderKind === 'system' ? (
        <div className="room-msg-system" data-testid="room-msg-system">
          <span className="room-seq">#{msg.seq}</span>
          <span>{msg.content}</span>
          <span className="room-time">{fmtClock(msg.createdAt)}</span>
        </div>
      ) : msg.senderKind === 'human' ? (
        <div className="room-msg-human" data-testid="room-msg-human">
          <div className="room-human-bubble">
            <div className="room-human-text" data-private="">
              {renderHumanTextWithMentions(msg.content, roles)}
            </div>
            {msg.attachments && msg.attachments.length > 0 && (
              <div className="room-att-tags">
                {msg.attachments.map((a, i) => (
                  <span key={i} className="room-att-tag">📎 {a.replace(/^"|"$/g, '').split(/[\\/]/).pop()}</span>
                ))}
              </div>
            )}
            <div className="room-human-foot">
              <span>#{msg.seq}</span>
              <span>{fmtClock(msg.createdAt)}</span>
              {msg.mentions.length > 0 && (
                <span>已派发 {msg.mentions.length} 位角色</span>
              )}
            </div>
          </div>
        </div>
      ) : (
        <article className="room-msg-bot" data-testid="room-msg-bot" data-role={msg.roleId ?? ''}>
          <div className="room-bot-head">
            <RoleAvatarGlyph
              avatar={role?.avatar ?? 'bot'}
              color={role?.color ?? '#78b3ff'}
              size={30}
            />
            <div className="room-bot-meta">
              <div className="room-bot-title-row">
                <strong className="room-bot-name">@{msg.senderName}</strong>
                {displayReadOnly !== undefined && (
                  <span className={`role-perm-tag ${displayReadOnly ? 'is-ro' : 'is-rw'}`}>
                    {displayReadOnly ? '只读' : '可写'}
                  </span>
                )}
                {displayAgent && (
                  <span className="room-cli-mini">
                    <AgentIcon agent={displayAgent} />
                    {displayModel ? `${displayModel} · ` : ''}{displayEffort ? `推理:${displayEffort} · ` : ''}{agentLabel(displayAgent, cliTools)}
                  </span>
                )}
                {msg.hop > 0 && <span className="room-hop-tag">接力 #{msg.hop}</span>}
              </div>
              <div className="room-bot-sub">
                <span>#{msg.seq}</span>
                <span>·</span>
                <span>{fmtClock(msg.createdAt)}</span>
                {msg.stepSummary && (
                  <>
                    <span>·</span>
                    <span>耗时 {fmtDurationMs(msg.stepSummary.durationMs)}</span>
                    {msg.stepSummary.toolCount > 0 && (
                      <span>· {msg.stepSummary.toolCount} 次工具调用</span>
                    )}
                  </>
                )}
              </div>
            </div>
            <div className="room-bot-links">
              {msg.sessionId && (
                <button
                  type="button"
                  className={`ghost small ${embeddedSessionId === msg.sessionId ? 'on' : ''}`}
                  onClick={() => onOpenTerminal(msg.sessionId!, msg.roleId)}
                  title="在当前群聊右侧内嵌查看该 Bot 的终端"
                  data-testid={`room-msg-term-${msg.seq}`}
                >
                  查看终端
                </button>
              )}
              {msg.taskId && (
                <button
                  type="button"
                  className="ghost small"
                  onClick={() => onOpenUsageDetail(msg.taskId!)}
                  title="打开该 Bot 的用量明细与上下文诊断报告"
                  data-testid={`room-msg-usage-${msg.seq}`}
                >
                  用量诊断
                </button>
              )}
            </div>
          </div>

          {msg.stepSummary && stepBlocksOnly(msg.stepSummary.blocks).length > 0 && (
            <div className="room-bot-steps" data-testid="room-bot-steps">
              <StepGroup
                blocks={stepBlocksOnly(msg.stepSummary.blocks)}
                privacy={privacy}
                projectPath={projectPath}
              />
            </div>
          )}

          {msg.readOnlyViolation && msg.readOnlyViolation.length > 0 && (
            <div className="room-alert-danger" data-testid="room-ro-violation">
              ⚠ 只读审计告警：检测到该只读角色运行期间工作区文件发生变化：{msg.readOnlyViolation.join('、')}
            </div>
          )}

          <div className="room-bot-content">
            <StreamMarkdown
              content={msg.content}
              projectPath={projectPath}
              privacy={privacy}
            />
          </div>

          {msg.handoffBlockedReason && (
            <div className="room-guard-notice" data-testid="room-handoff-blocked">
              🛡 防死循环拦截：{msg.handoffBlockedReason}
            </div>
          )}
          {msg.suggestedHandoffs && msg.suggestedHandoffs.length > 0 && (
            <div className="room-suggest-bar" data-testid="room-suggested-handoffs">
              <span className="room-suggest-label">手动触发后续角色：</span>
              {msg.suggestedHandoffs.map((h) => (
                <button
                  key={h.roleId}
                  type="button"
                  className="ghost small room-suggest-btn"
                  title={h.blockedReason || h.reason || `点击触发 @${h.roleName}`}
                  onClick={() => onTriggerSuggested(h.roleId, h.reason, msg.id)}
                >
                  @{h.roleName}{h.reason ? ` · ${h.reason.slice(0, 24)}` : ''}
                </button>
              ))}
            </div>
          )}
        </article>
      )}

      {cpsHere.map((cp) => {
        const open = !!expandedCheckpoints[cp.id];
        return (
          <div key={cp.id} className="room-checkpoint-card" data-testid="room-checkpoint-card">
            <button
              type="button"
              className="room-cp-head"
              onClick={() => onToggleCheckpoint(cp.id)}
            >
              <span>📦 上下文压缩 Checkpoint（覆盖 #1–#{cp.upToSeq}，共 {cp.sourceMessagesCount} 条 · {fmtTokens(cp.originalTokens)} → {fmtTokens(cp.summaryTokens)} tok · {cp.mode === 'ai' ? 'AI 精炼' : '规则摘要'}）</span>
              <span>{open ? '收起摘要' : '展开摘要'}</span>
            </button>
            {open && (
              <div className="room-cp-body">
                <StreamMarkdown content={cp.summary} projectPath={projectPath} privacy={privacy} />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
});

function stepBlocksOnly(blocks: StreamBlock[] | undefined): StepBlock[] {
  if (!blocks?.length) return [];
  return blocks.filter((b): b is StepBlock => b.kind === 'step');
}

interface TurnProgress {
  earlier: StepBlock[]; // finished steps of this turn, folded into one summary line
  latest: StepBlock | null; // newest step, shown open with its thinking preview and tool calls
  note: string; // newest interim assistant text of this turn ("先看一下 X…")
  noteAfterLatest: boolean;
}

// What a working room bot is doing right now: blocks after the last user message (the room prompt).
function currentTurnProgress(stream: SessionStreamState | undefined): TurnProgress {
  const empty: TurnProgress = { earlier: [], latest: null, note: '', noteAfterLatest: false };
  const blocks = stream?.blocks;
  if (!blocks?.length) return empty;
  let start = 0;
  for (let i = blocks.length - 1; i >= 0; i--) {
    if (blocks[i].kind === 'user') {
      start = i + 1;
      break;
    }
  }
  const steps: StepBlock[] = [];
  let lastStepIdx = -1;
  let note = '';
  let noteIdx = -1;
  for (let i = start; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.kind === 'step') {
      steps.push(b);
      lastStepIdx = i;
    } else if (b.kind === 'assistant' && b.text.trim()) {
      note = b.text.trim();
      noteIdx = i;
    }
  }
  return {
    earlier: steps.slice(0, -1),
    latest: steps.at(-1) ?? null,
    note,
    noteAfterLatest: noteIdx > lastStepIdx,
  };
}

export interface RoomHallProps {
  visible: boolean;
  projects: Project[];
  roles: BotRole[];
  rooms: ChatRoom[];
  sessions: SessionInfo[];
  agents: AgentKind[];
  cliTools?: CliToolInfo[];
  quota: Partial<Record<AgentKind, QuotaInfo>>;
  contextById: Record<string, SessionContext>;
  activityById: Record<string, SessionActivity>;
  streamStates: Record<string, SessionStreamState>;
  roomEventTick: { roomId: string; seq: number } | null;
  liveRoomMessages: Record<string, RoomMessage[]>;
  liveRoomCheckpoints: Record<string, RoomCheckpoint[]>;
  privacy: boolean;
  now: number;
  onRolesChanged(roles: BotRole[]): void;
  onOpenSession?(sessionId: string): void;
  onOpenUsageDetail(taskId: string): void;
  onNotice(msg: string): void;
}

export function RoomHall({
  visible,
  projects,
  roles,
  rooms,
  sessions,
  agents,
  cliTools,
  quota,
  contextById,
  activityById,
  streamStates,
  liveRoomMessages,
  liveRoomCheckpoints,
  privacy,
  now,
  onRolesChanged,
  onOpenUsageDetail,
  onNotice,
}: RoomHallProps) {
  const [subView, setSubView] = useState<'chat' | 'roles'>('chat');
  const [activeRoomId, setActiveRoomId] = useState<string | null>(() => rooms.find((r) => !r.archived)?.id ?? rooms[0]?.id ?? null);
  const [showDiagRail, setShowDiagRail] = useState(true);
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [showRoomSettings, setShowRoomSettings] = useState(false);
  const [confirmDeleteRoom, setConfirmDeleteRoom] = useState(false);
  const [showArchivedRooms, setShowArchivedRooms] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [embeddedTerm, setEmbeddedTerm] = useState<{ sessionId: string; roleId?: string } | null>(null);
  const [termSplitPct, setTermSplitPct] = useState(50);
  const [termWide, setTermWide] = useState(false);
  const restoreDiagOnTermCloseRef = useRef(false);
  const workspaceRef = useRef<HTMLDivElement>(null);
  const activeRoomIdRef = useRef<string | null>(activeRoomId);
  activeRoomIdRef.current = activeRoomId;
  const diagReqSeqRef = useRef(0);
  const historyFetchingRef = useRef<Set<string>>(new Set());
  const historyPendingRetryRef = useRef<Set<string>>(new Set());

  // History loaded from REST, merged with live WS appends
  const [fetchedMessages, setFetchedMessages] = useState<Record<string, RoomMessage[]>>({});
  const [fetchedCheckpoints, setFetchedCheckpoints] = useState<Record<string, RoomCheckpoint[]>>({});
  const [diagnostics, setDiagnostics] = useState<RoomDiagnostics | null>(null);
  const [diagLoading, setDiagLoading] = useState(false);
  const [expandedCheckpoints, setExpandedCheckpoints] = useState<Record<string, boolean>>({});
  const [busyAction, setBusyAction] = useState<string | null>(null);

  // Per-room Composer state (isolated by roomId so switching rooms NEVER mixes drafts or attachments)
  const [draftsByRoom, setDraftsByRoom] = useState<Record<string, string>>({});
  const [attachmentsByRoom, setAttachmentsByRoom] = useState<Record<string, string[]>>({});
  const [uploadingByRoom, setUploadingByRoom] = useState<Record<string, boolean>>({});
  const [sendingByRoom, setSendingByRoom] = useState<Record<string, boolean>>({});
  const [mentionQuery, setMentionQuery] = useState<{ start: number; query: string } | null>(null);
  const [mentionIdx, setMentionIdx] = useState(0);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const timelineRef = useRef<HTMLDivElement>(null);
  const timelineEndRef = useRef<HTMLDivElement>(null);
  const nearBottomRef = useRef(true);
  const forceScrollNextRef = useRef(true);

  // Create room modal form
  const [newRoomProjectId, setNewRoomProjectId] = useState<string>(() => projects[0]?.id ?? '');
  const [newRoomTitle, setNewRoomTitle] = useState('');
  const [newRoomRoleIds, setNewRoomRoleIds] = useState<string[]>([]);
  const [createErr, setCreateErr] = useState('');
  const [creatingRoom, setCreatingRoom] = useState(false);

  const input = activeRoomId ? (draftsByRoom[activeRoomId] ?? '') : '';
  const attachments = activeRoomId ? (attachmentsByRoom[activeRoomId] ?? []) : [];
  const uploading = activeRoomId ? Boolean(uploadingByRoom[activeRoomId]) : false;
  const sending = activeRoomId ? Boolean(sendingByRoom[activeRoomId]) : false;

  const setCurrentInput = useCallback((updater: string | ((prev: string) => string)) => {
    const rid = activeRoomIdRef.current;
    if (!rid) return;
    setDraftsByRoom((prev) => {
      const cur = prev[rid] ?? '';
      const nextVal = typeof updater === 'function' ? updater(cur) : updater;
      if (nextVal === cur) return prev;
      return { ...prev, [rid]: nextVal };
    });
  }, []);

  // Room settings modal form
  const [editTitle, setEditTitle] = useState('');
  const [editRoleIds, setEditRoleIds] = useState<string[]>([]);
  const [editGuard, setEditGuard] = useState<RoomGuardConfig | null>(null);

  const rolesById = useMemo(() => new Map(roles.map((r) => [r.id, r])), [roles]);
  const projectsById = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);
  const sessionsById = useMemo(() => new Map(sessions.map((s) => [s.id, s])), [sessions]);

  // Keep activeRoomId valid & prune caches when rooms are deleted
  useEffect(() => {
    const validIds = new Set(rooms.map((r) => r.id));
    if (!activeRoomId || !validIds.has(activeRoomId)) {
      setActiveRoomId(rooms.find((r) => !r.archived)?.id ?? rooms[0]?.id ?? null);
    }
    setFetchedMessages((prev) => {
      const stale = Object.keys(prev).filter((k) => !validIds.has(k));
      if (!stale.length) return prev;
      const next = { ...prev };
      for (const k of stale) delete next[k];
      return next;
    });
    setFetchedCheckpoints((prev) => {
      const stale = Object.keys(prev).filter((k) => !validIds.has(k));
      if (!stale.length) return prev;
      const next = { ...prev };
      for (const k of stale) delete next[k];
      return next;
    });
    setDraftsByRoom((prev) => {
      const stale = Object.keys(prev).filter((k) => !validIds.has(k));
      if (!stale.length) return prev;
      const next = { ...prev };
      for (const k of stale) delete next[k];
      return next;
    });
    setAttachmentsByRoom((prev) => {
      const stale = Object.keys(prev).filter((k) => !validIds.has(k));
      if (!stale.length) return prev;
      const next = { ...prev };
      for (const k of stale) delete next[k];
      return next;
    });
  }, [rooms, activeRoomId]);

  useEffect(() => {
    if (!newRoomProjectId && projects[0]) setNewRoomProjectId(projects[0].id);
  }, [projects, newRoomProjectId]);

  const activeRoom = useMemo(
    () => (activeRoomId ? rooms.find((r) => r.id === activeRoomId) ?? null : null),
    [rooms, activeRoomId],
  );
  const activeProject = activeRoom ? projectsById.get(activeRoom.projectId) : undefined;

  // Load room messages & checkpoints when switching rooms or catching up after WS reconnect
  const loadHistory = useCallback(async (roomId: string) => {
    if (historyFetchingRef.current.has(roomId)) {
      // Queue one follow-up fetch after the in-flight request completes so reconnect gaps are never missed!
      historyPendingRetryRef.current.add(roomId);
      return;
    }
    historyFetchingRef.current.add(roomId);
    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/messages`);
      if (!res.ok) return;
      const json = (await res.json()) as { messages: RoomMessage[]; checkpoints: RoomCheckpoint[] };
      setFetchedMessages((prev) => ({ ...prev, [roomId]: json.messages ?? [] }));
      setFetchedCheckpoints((prev) => ({ ...prev, [roomId]: json.checkpoints ?? [] }));
    } catch { /* ignore */ }
    finally {
      historyFetchingRef.current.delete(roomId);
      if (historyPendingRetryRef.current.delete(roomId)) {
        void loadHistory(roomId);
      }
    }
  }, []);

  const loadDiagnostics = useCallback(async (roomId: string, silent = false) => {
    const seq = ++diagReqSeqRef.current;
    if (!silent) setDiagLoading(true);
    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/diagnostics`);
      if (!res.ok) return;
      const json = (await res.json()) as RoomDiagnostics;
      // Ignore stale responses if user switched rooms or a newer request completed
      if (diagReqSeqRef.current !== seq || activeRoomIdRef.current !== roomId) return;
      setDiagnostics(json);
    } catch { /* ignore */ }
    finally {
      if (!silent) setDiagLoading(false);
    }
  }, []);

  useEffect(() => {
    setDiagnostics(null);
    setMentionQuery(null);
    forceScrollNextRef.current = true;
    nearBottomRef.current = true;
    if (!visible || !activeRoomId || subView !== 'chat') return;
    void loadHistory(activeRoomId);
    void loadDiagnostics(activeRoomId);
  }, [visible, activeRoomId, subView, loadHistory, loadDiagnostics]);

  // Periodic diagnostics refresh while visible
  useEffect(() => {
    if (!visible || !activeRoomId || subView !== 'chat') return;
    const t = setInterval(() => void loadDiagnostics(activeRoomId, true), 8_000);
    return () => clearInterval(t);
  }, [visible, activeRoomId, subView, loadDiagnostics]);

  // Merge fetched + live WS messages & checkpoints cleanly by id
  const messages = useMemo(() => {
    if (!activeRoomId) return [];
    const base = fetchedMessages[activeRoomId] ?? [];
    const live = liveRoomMessages[activeRoomId] ?? [];
    const byId = new Map<string, RoomMessage>();
    for (const m of base) byId.set(m.id, m);
    for (const m of live) byId.set(m.id, m);
    return [...byId.values()].sort((a, b) => a.seq - b.seq);
  }, [activeRoomId, fetchedMessages, liveRoomMessages]);

  const checkpoints = useMemo(() => {
    if (!activeRoomId) return [];
    const base = fetchedCheckpoints[activeRoomId] ?? [];
    const live = liveRoomCheckpoints[activeRoomId] ?? [];
    const byId = new Map<string, RoomCheckpoint>();
    for (const c of base) byId.set(c.id, c);
    for (const c of live) byId.set(c.id, c);
    return [...byId.values()].sort((a, b) => a.upToSeq - b.upToSeq);
  }, [activeRoomId, fetchedCheckpoints, liveRoomCheckpoints]);

  // Catch up missed room history whenever room.lastSeq advances ahead of local timeline OR a mid-sequence gap exists (e.g. WS reconnect!)
  const lastMsgSeq = messages.at(-1)?.seq ?? 0;
  const activeRoomLastSeq = activeRoom?.lastSeq ?? 0;
  const hasSeqGap = activeRoomLastSeq > lastMsgSeq || (activeRoomLastSeq > 0 && messages.length < activeRoomLastSeq);
  useEffect(() => {
    if (!visible || !activeRoomId || subView !== 'chat') return;
    if (hasSeqGap) {
      void loadHistory(activeRoomId);
    }
  }, [visible, activeRoomId, subView, hasSeqGap, activeRoomLastSeq, loadHistory]);

  // Refresh diagnostics whenever a new message arrives in active room
  useEffect(() => {
    if (!visible || !activeRoomId || subView !== 'chat') return;
    if (lastMsgSeq > 0) void loadDiagnostics(activeRoomId, true);
  }, [visible, activeRoomId, subView, lastMsgSeq, loadDiagnostics]);

  // Smart auto-scroll: follow new messages ONLY when already near bottom or right after switching rooms / sending
  useEffect(() => {
    if (!visible || subView !== 'chat') return;
    if (!forceScrollNextRef.current && !nearBottomRef.current) return;
    forceScrollNextRef.current = false;
    timelineEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [visible, subView, activeRoomId, messages.length]);

  // Subscribe to `watch-stream` for every actively working/needs_you member bot in the active room!
  const watchedSessionKey = useMemo(() => {
    if (!visible || subView !== 'chat' || !activeRoom) return '';
    const ids = Object.values(activeRoom.members)
      .filter((m) => m.sessionId && (m.status === 'working' || m.status === 'needs_you'))
      .map((m) => m.sessionId!)
      .sort();
    return ids.join(',');
  }, [visible, subView, activeRoom]);

  useEffect(() => {
    const releases = (watchedSessionKey ? watchedSessionKey.split(',') : []).map(watchStream);
    return () => {
      for (const release of releases) release();
    };
  }, [watchedSessionKey]);

  const activeRoomMembers = useMemo(() => {
    if (!activeRoom) return [];
    return Object.entries(activeRoom.members).map(([roleId, state]) => ({
      roleId,
      state,
      role: rolesById.get(roleId),
    }));
  }, [activeRoom, rolesById]);

  const liveWorkingMembers = useMemo(
    () => activeRoomMembers.filter((x) => x.state.status === 'working' || x.state.status === 'needs_you'),
    [activeRoomMembers],
  );

  const terminalMemberOptions = useMemo<RoomTerminalMemberOption[]>(() => {
    const opts: RoomTerminalMemberOption[] = [];
    for (const { roleId, state, role } of activeRoomMembers) {
      if (!role || !state.sessionId) continue;
      opts.push({
        roleId,
        role,
        sessionId: state.sessionId,
        status: state.status,
      });
    }
    return opts;
  }, [activeRoomMembers]);

  const openEmbeddedTerminal = useCallback((sessionId: string, roleId?: string) => {
    if (embeddedTerm?.sessionId === sessionId) {
      focusOnly(sessionId);
      return;
    }
    if (!embeddedTerm && showDiagRail && (typeof window === 'undefined' || window.innerWidth < 1800)) {
      restoreDiagOnTermCloseRef.current = true;
      setShowDiagRail(false);
    }
    setEmbeddedTerm({ sessionId, roleId });
  }, [embeddedTerm, showDiagRail]);

  const closeEmbeddedTerminal = useCallback(() => {
    setEmbeddedTerm(null);
    if (restoreDiagOnTermCloseRef.current) {
      restoreDiagOnTermCloseRef.current = false;
      setShowDiagRail(true);
    }
  }, []);

  // Close embedded terminal when switching rooms so another room's terminal never lingers
  useEffect(() => {
    setEmbeddedTerm(null);
    if (restoreDiagOnTermCloseRef.current) {
      restoreDiagOnTermCloseRef.current = false;
      setShowDiagRail(true);
    }
  }, [activeRoomId]);

  const embeddedTermRoleId = useMemo(() => {
    if (!embeddedTerm) return undefined;
    if (embeddedTerm.roleId) return embeddedTerm.roleId;
    return activeRoomMembers.find((m) => m.state.sessionId === embeddedTerm.sessionId)?.roleId;
  }, [embeddedTerm, activeRoomMembers]);

  const embeddedTermRole = embeddedTermRoleId ? rolesById.get(embeddedTermRoleId) : undefined;
  const embeddedTermMemberState = embeddedTermRoleId && activeRoom ? activeRoom.members[embeddedTermRoleId] : undefined;
  const embeddedTermMemberStatus =
    embeddedTerm && embeddedTermMemberState && embeddedTermMemberState.sessionId === embeddedTerm.sessionId
      ? embeddedTermMemberState.status
      : undefined;
  const effectiveTermWidthPct = termWide ? 72 : termSplitPct;

  // Mention autocomplete items
  const mentionOptions = useMemo(() => {
    if (!activeRoom || !mentionQuery) return [];
    const q = mentionQuery.query.trim().toLowerCase();
    const memberRoles = Object.keys(activeRoom.members)
      .map((id) => rolesById.get(id))
      .filter((r): r is BotRole => Boolean(r));
    const items: Array<{ key: string; insert: string; label: string; desc: string; role?: BotRole }> = [];
    const roCount = memberRoles.filter((r) => r.readOnly).length;
    if (roCount >= 2 && (!q || '全体只读'.includes(q) || 'readonly'.includes(q))) {
      items.push({
        key: '__all_ro',
        insert: '@全体只读 ',
        label: '@全体只读',
        desc: `同时并行触发群内全部 ${roCount} 位只读角色`,
      });
    }
    for (const r of memberRoles) {
      if (!q || r.name.toLowerCase().includes(q) || r.id.toLowerCase().includes(q) || r.description.toLowerCase().includes(q)) {
        items.push({ key: r.id, insert: `@${r.name} `, label: `@${r.name}`, desc: r.description, role: r });
      }
    }
    return items;
  }, [activeRoom, mentionQuery, rolesById]);

  // Dispatch plan preview before sending
  const dispatchPlan = useMemo(() => {
    if (!activeRoom) return { parallelRo: [] as BotRole[], serialWrite: [] as BotRole[] };
    const ids = previewMentions(input, roles, Object.keys(activeRoom.members));
    const parallelRo: BotRole[] = [];
    const serialWrite: BotRole[] = [];
    for (const id of ids) {
      const r = rolesById.get(id);
      if (!r) continue;
      if (isStrictReadOnlyClient(r)) parallelRo.push(r);
      else serialWrite.push(r);
    }
    return { parallelRo, serialWrite };
  }, [activeRoom, input, roles, rolesById]);

  const handleInputChange = (value: string) => {
    setCurrentInput(value);
    const el = textareaRef.current;
    const caret = el ? (el.selectionStart ?? value.length) : value.length;
    const before = value.slice(0, caret);
    // Allow Chinese chars directly before `@` (e.g. `请让@审`) while still ignoring email addresses
    const m = before.match(/(?:^|[^A-Za-z0-9_.+-])@([^\s@]{0,24})$/);
    if (m) {
      const start = caret - m[1].length - 1;
      setMentionQuery({ start, query: m[1] });
      setMentionIdx(0);
    } else {
      setMentionQuery(null);
    }
  };

  const applyMention = (insertText: string) => {
    if (!mentionQuery) return;
    const el = textareaRef.current;
    const caret = el ? (el.selectionStart ?? input.length) : input.length;
    const next = input.slice(0, mentionQuery.start) + insertText + input.slice(caret);
    setCurrentInput(next);
    setMentionQuery(null);
    requestAnimationFrame(() => {
      if (el) {
        const pos = mentionQuery.start + insertText.length;
        el.focus();
        el.setSelectionRange(pos, pos);
      }
    });
  };

  const insertRoleChip = (roleName: string) => {
    const token = `@${roleName} `;
    setCurrentInput((prev) => (prev.trim() ? `${prev.trimEnd()} ${token}` : token));
    textareaRef.current?.focus();
  };

  const handleSend = async () => {
    if (!activeRoom || sending || activeRoom.archived) return;
    const targetRoomId = activeRoom.id;
    const text = input.trim();
    const attList = [...attachments];
    if (!text && attList.length === 0) return;
    setSendingByRoom((prev) => ({ ...prev, [targetRoomId]: true }));
    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(targetRoomId)}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: text, attachments: attList }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || '发送失败');
      // Clear ONLY the exact sent draft/attachments for targetRoomId so concurrent edits or uploads in the same/other room are NEVER lost!
      setDraftsByRoom((prev) => ((prev[targetRoomId] ?? '').trim() === text ? { ...prev, [targetRoomId]: '' } : prev));
      setAttachmentsByRoom((prev) => {
        const cur = prev[targetRoomId] ?? [];
        if (attList.length === 0) return prev;
        const remaining = [...cur];
        for (const sentAtt of attList) {
          const idx = remaining.indexOf(sentAtt);
          if (idx >= 0) remaining.splice(idx, 1);
        }
        return { ...prev, [targetRoomId]: remaining };
      });
      if (activeRoomIdRef.current === targetRoomId) {
        setMentionQuery(null);
        forceScrollNextRef.current = true;
      }
    } catch (e) {
      onNotice((e as Error).message);
    } finally {
      setSendingByRoom((prev) => ({ ...prev, [targetRoomId]: false }));
    }
  };

  const handleComposerKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (mentionQuery && mentionOptions.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setMentionIdx((i) => (i + 1) % mentionOptions.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setMentionIdx((i) => (i - 1 + mentionOptions.length) % mentionOptions.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        applyMention(mentionOptions[Math.min(mentionIdx, mentionOptions.length - 1)].insert);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setMentionQuery(null);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void handleSend();
    }
  };

  const handleUploadFiles = async (files: FileList | null) => {
    const targetRoomId = activeRoomIdRef.current;
    if (!files?.length || !targetRoomId) return;
    setUploadingByRoom((prev) => ({ ...prev, [targetRoomId]: true }));
    try {
      const uploaded: string[] = [];
      for (const file of Array.from(files)) {
        const res = await fetch('/api/attachments/file', {
          method: 'POST',
          headers: {
            'Content-Type': file.type || 'application/octet-stream',
            'X-File-Name': encodeURIComponent(file.name),
          },
          body: file,
        });
        const json = await res.json();
        if (!res.ok) throw new Error(json.error || `上传 ${file.name} 失败`);
        if (json.name) uploaded.push(json.name);
      }
      setAttachmentsByRoom((prev) => ({
        ...prev,
        [targetRoomId]: [...(prev[targetRoomId] ?? []), ...uploaded],
      }));
    } catch (e) {
      onNotice((e as Error).message);
    } finally {
      setUploadingByRoom((prev) => ({ ...prev, [targetRoomId]: false }));
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const runRoomAction = useCallback(async (key: string, fn: () => Promise<void>) => {
    setBusyAction(key);
    try { await fn(); }
    catch (e) { onNotice((e as Error).message); }
    finally { setBusyAction(null); }
  }, [onNotice]);

  const handleToggleCheckpoint = useCallback((id: string) => {
    setExpandedCheckpoints((prev) => ({ ...prev, [id]: !prev[id] }));
  }, []);

  const handleTriggerSuggested = useCallback((roleId: string, note: string | undefined, sourceMessageId: string) => {
    const rid = activeRoomIdRef.current;
    if (!rid) return;
    void runRoomAction(`trigger-${roleId}`, async () => {
      const res = await fetch(`/api/rooms/${encodeURIComponent(rid)}/trigger`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roleId, note, sourceMessageId }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || '触发失败');
    });
  }, [runRoomAction]);

  const handleStopMember = useCallback((roleId: string, roleName: string) => {
    const rid = activeRoomIdRef.current;
    if (!rid) return;
    void runRoomAction(`stop-${roleId}`, async () => {
      const res = await fetch(`/api/rooms/${encodeURIComponent(rid)}/members/${encodeURIComponent(roleId)}/stop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || '中止失败');
      onNotice(`已中止 @${roleName}`);
      void loadDiagnostics(rid, true);
    });
  }, [runRoomAction, onNotice, loadDiagnostics]);

  const openCreateRoomModal = () => {
    setCreateErr('');
    setNewRoomTitle('');
    setNewRoomProjectId(projects[0]?.id ?? '');
    setNewRoomRoleIds(roles.slice(0, 6).map((r) => r.id));
    setShowCreateModal(true);
  };

  const handleCreateRoom = async () => {
    if (creatingRoom) return;
    setCreateErr('');
    if (!newRoomProjectId) { setCreateErr('请先在工作台添加至少一个项目'); return; }
    if (newRoomRoleIds.length === 0) { setCreateErr('请至少勾选 1 位职位成员'); return; }
    setCreatingRoom(true);
    try {
      const res = await fetch('/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: newRoomProjectId, title: newRoomTitle.trim() || undefined, roleIds: newRoomRoleIds }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || '创建失败');
      setShowCreateModal(false);
      setMobileNavOpen(false);
      setSubView('chat');
      setActiveRoomId(json.id);
      onNotice(`已创建群聊大厅「${json.title}」`);
    } catch (e) {
      setCreateErr((e as Error).message);
    } finally {
      setCreatingRoom(false);
    }
  };

  const openRoomSettingsModal = () => {
    if (!activeRoom) return;
    setEditTitle(activeRoom.title);
    setEditRoleIds(Object.keys(activeRoom.members));
    setEditGuard({ ...activeRoom.guard });
    setConfirmDeleteRoom(false);
    setShowRoomSettings(true);
  };

  const handleSaveRoomSettings = async () => {
    if (!activeRoom || !editGuard) return;
    await runRoomAction('save-room', async () => {
      const res = await fetch(`/api/rooms/${encodeURIComponent(activeRoom.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: editTitle.trim(), roleIds: editRoleIds, guard: editGuard }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || '更新失败');
      setShowRoomSettings(false);
      onNotice('已更新群聊配置与防护规则');
    });
  };

  const handleUpdateGuardQuick = async (patch: Partial<RoomGuardConfig>) => {
    if (!activeRoom) return;
    await runRoomAction('guard-quick', async () => {
      const res = await fetch(`/api/rooms/${encodeURIComponent(activeRoom.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ guard: { ...activeRoom.guard, ...patch } }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || '保存防护策略失败');
    });
  };

  // Group rooms by project for left sidebar
  const roomsByProject = useMemo(() => {
    const map = new Map<string, ChatRoom[]>();
    for (const r of rooms) {
      if (r.archived) continue;
      const arr = map.get(r.projectId) ?? [];
      arr.push(r);
      map.set(r.projectId, arr);
    }
    return [...map.entries()].map(([pid, list]) => ({
      project: projectsById.get(pid),
      projectId: pid,
      rooms: list.sort((a, b) => b.updatedAt - a.updatedAt),
    }));
  }, [rooms, projectsById]);

  const archivedRooms = useMemo(
    () => rooms.filter((r) => r.archived).sort((a, b) => b.updatedAt - a.updatedAt),
    [rooms],
  );

  const checkpointsBySeq = useMemo(() => {
    const m = new Map<number, RoomCheckpoint[]>();
    for (const cp of checkpoints) {
      const arr = m.get(cp.upToSeq) ?? [];
      arr.push(cp);
      m.set(cp.upToSeq, arr);
    }
    return m;
  }, [checkpoints]);

  if (!visible) return null;

  return (
    <div className="room-shell" data-testid="room-hall">
      {/* Left Navigation Rail */}
      <aside className={`room-left ${mobileNavOpen ? 'is-open' : ''}`}>
        <div className="room-left-head">
          <div className="room-mode-tabs">
            <button
              type="button"
              className={`room-mode-btn ${subView === 'chat' ? 'on' : ''}`}
              onClick={() => { setSubView('chat'); setMobileNavOpen(false); }}
              data-testid="room-subtab-chat"
            >
              群聊大厅 ({rooms.filter((r) => !r.archived).length})
            </button>
            <button
              type="button"
              className={`room-mode-btn ${subView === 'roles' ? 'on' : ''}`}
              onClick={() => { setSubView('roles'); setMobileNavOpen(false); }}
              data-testid="room-subtab-roles"
            >
              职位工牌 ({roles.length})
            </button>
          </div>
          <button
            type="button"
            className="primary room-new-btn"
            onClick={openCreateRoomModal}
            data-testid="room-create-btn"
            disabled={projects.length === 0}
            title={projects.length === 0 ? '请先在工作台添加项目' : '新建多 Agent 共享群聊大厅'}
          >
            + 新建群聊
          </button>
        </div>

        <div className="room-left-list">
          {roomsByProject.length === 0 ? (
            <div className="room-empty-side">
              还没有群聊大厅。点击「+ 新建群聊」，把不同 CLI 的职位拉进同一个项目房间协同工作。
            </div>
          ) : (
            roomsByProject.map(({ project, projectId, rooms: list }) => (
              <div key={projectId} className="room-proj-group">
                <div className="room-proj-label" data-private={projectPrivacyAttr(project)}>{project?.name ?? '未知项目'}</div>
                {list.map((r) => {
                  const workingCount = Object.values(r.members).filter((m) => m.status === 'working').length;
                  const needsCount = Object.values(r.members).filter((m) => m.status === 'needs_you').length;
                  const isActive = subView === 'chat' && activeRoomId === r.id;
                  return (
                    <button
                      key={r.id}
                      type="button"
                      className={`room-list-item ${isActive ? 'on' : ''}`}
                      data-testid={`room-item-${r.id}`}
                      onClick={() => { setSubView('chat'); setActiveRoomId(r.id); setMobileNavOpen(false); }}
                    >
                      <div className="room-list-top">
                        <span className="room-list-title" data-private="">{r.title}</span>
                        {r.paused && <span className="room-pill is-paused">已暂停</span>}
                        {!r.paused && needsCount > 0 && <span className="room-pill is-warn">需处理 {needsCount}</span>}
                        {!r.paused && workingCount > 0 && <span className="room-pill is-work">执行中 {workingCount}</span>}
                      </div>
                      <div className="room-list-meta">
                        <span>{Object.keys(r.members).length} 位成员</span>
                        <span>·</span>
                        <span>{r.lastSeq} 条消息</span>
                      </div>
                    </button>
                  );
                })}
              </div>
            ))
          )}
          {archivedRooms.length > 0 && (
            <div className="room-archived-group">
              <button
                type="button"
                className="room-archived-toggle"
                onClick={() => setShowArchivedRooms((v) => !v)}
                data-testid="room-archived-toggle"
              >
                <span>已归档群聊 ({archivedRooms.length})</span>
                <span>{showArchivedRooms ? '收起' : '展开'}</span>
              </button>
              {showArchivedRooms && archivedRooms.map((r) => {
                const isActive = subView === 'chat' && activeRoomId === r.id;
                return (
                  <button
                    key={r.id}
                    type="button"
                    className={`room-list-item ${isActive ? 'on' : ''}`}
                    data-testid={`room-item-${r.id}`}
                    onClick={() => { setSubView('chat'); setActiveRoomId(r.id); setMobileNavOpen(false); }}
                  >
                    <div className="room-list-top">
                      <span className="room-list-title" data-private="">{r.title}</span>
                      <span className="room-pill is-paused">已归档</span>
                    </div>
                    <div className="room-list-meta">
                      <span>{projectsById.get(r.projectId)?.name ?? '未知项目'}</span>
                      <span>·</span>
                      <span>{r.lastSeq} 条消息</span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </aside>

      {/* Main Content Area */}
      {subView === 'roles' ? (
        <section className="room-roles-stage">
          <RoleRegistry
            roles={roles}
            agents={agents}
            cliTools={cliTools}
            onRolesChanged={onRolesChanged}
            onNotice={onNotice}
          />
        </section>
      ) : !activeRoom ? (
        <section className="room-empty-stage">
          <div className="room-empty-card">
            <h2>多 Agent 共享群聊大厅</h2>
            <p>把绑定 Claude Code、Codex、Antigravity 的不同职位拉进同一个房间，通过 @ 精准调度、实时查看每个 Bot 的执行步骤，内置防死循环护栏、仓库级单写锁与上下文诊断压缩。</p>
            <div className="room-empty-actions">
              <button type="button" className="primary" onClick={openCreateRoomModal} disabled={projects.length === 0}>
                + 创建第一个群聊大厅
              </button>
              <button type="button" className="ghost" onClick={() => setSubView('roles')}>
                先看看职位工牌（{roles.length} 位）
              </button>
            </div>
          </div>
        </section>
      ) : (
        <div className="room-workspace" ref={workspaceRef}>
          {/* Center Chat Timeline & Composer */}
          <section className="room-center">
            <header className="room-header">
              <div className="room-header-main">
                <div className="room-header-title-row">
                  <button
                    type="button"
                    className={`ghost small room-mobile-nav-btn ${mobileNavOpen ? 'on' : ''}`}
                    onClick={() => setMobileNavOpen((v) => !v)}
                    aria-label="切换群聊导航"
                  >
                    ☰ 列表
                  </button>
                  <h2 className="room-title" data-testid="room-active-title" data-private="">{activeRoom.title}</h2>
                  <span className="room-proj-chip" data-private={projectPrivacyAttr(activeProject)}>{activeProject?.name ?? ''}</span>
                  <span className="room-guard-chip" title="默认禁止 Agent 自动互踢，仓库级单写锁保护并发改文件">
                    {activeRoom.guard.allowAgentHandoff
                      ? `受控交棒 ≤${activeRoom.guard.maxChainHops}跳`
                      : '防死循环护栏 · 仅人类 @ 触发'}
                  </span>
                </div>
                <div className="room-roster-strip">
                  {activeRoomMembers.map(({ roleId, state, role }) => {
                    if (!role) return null;
                    return (
                      <button
                        key={roleId}
                        type="button"
                        className={`room-member-chip is-${state.status}`}
                        onClick={() => insertRoleChip(role.name)}
                        title={`点击快速插入 @${role.name}（${role.readOnly ? '只读' : '可写'} · ${agentLabel(role.agent, cliTools)}）`}
                        data-testid={`room-member-chip-${roleId}`}
                      >
                        <span className="room-member-dot" style={{ background: state.status === 'working' ? 'var(--work)' : state.status === 'needs_you' ? 'var(--signal)' : state.status === 'queued' ? '#c69ac2' : role.color }} />
                        <AgentIcon agent={role.agent} fallbackAgent={quotaVendorOf(role.agent, cliTools)} />
                        <span>@{role.name}</span>
                        {state.status === 'working' && <span className="room-member-tag">执行中</span>}
                        {state.status === 'queued' && <span className="room-member-tag">排队{state.queueDepth ? `(${state.queueDepth})` : ''}</span>}
                        {state.status === 'needs_you' && <span className="room-member-tag is-warn">等你</span>}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="room-header-actions">
                <button
                  type="button"
                  className="ghost small"
                  onClick={() => void runRoomAction('compact-room', async () => {
                    const res = await fetch(`/api/rooms/${encodeURIComponent(activeRoom.id)}/compact`, {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ keepRecent: 6, useAi: false }),
                    });
                    const json = await res.json();
                    if (!res.ok) throw new Error(json.error || '压缩失败');
                    onNotice('已完成群聊历史压缩，原消息保留可随时展开');
                    void loadDiagnostics(activeRoom.id, true);
                  })}
                  disabled={busyAction === 'compact-room'}
                  data-testid="room-compact-btn"
                  title="将早期历史折叠生成结构化 Checkpoint 摘要，降低冷启动/重置上下文开销"
                >
                  压缩历史
                </button>
                {activeRoom.paused ? (
                  <button
                    type="button"
                    className="primary small"
                    onClick={() => void runRoomAction('resume', async () => {
                      const res = await fetch(`/api/rooms/${encodeURIComponent(activeRoom.id)}/resume`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: '{}',
                      });
                      const json = await res.json();
                      if (!res.ok) throw new Error(json.error || '恢复失败');
                    })}
                    data-testid="room-resume-btn"
                  >
                    恢复大厅
                  </button>
                ) : (
                  <button
                    type="button"
                    className="ghost small danger"
                    onClick={() => void runRoomAction('pause', async () => {
                      const res = await fetch(`/api/rooms/${encodeURIComponent(activeRoom.id)}/pause`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: '{}',
                      });
                      const json = await res.json();
                      if (!res.ok) throw new Error(json.error || '暂停失败');
                    })}
                    data-testid="room-pause-btn"
                    title="紧急熔断：清空所有待派发队列、释放写锁并中断正在运行的 Bot"
                  >
                    紧急暂停
                  </button>
                )}
                <button type="button" className="ghost small" onClick={openRoomSettingsModal} data-testid="room-settings-btn">
                  设置
                </button>
                <button
                  type="button"
                  className={`ghost small ${showDiagRail ? 'on' : ''}`}
                  onClick={() => {
                    restoreDiagOnTermCloseRef.current = false;
                    setShowDiagRail((v) => !v);
                  }}
                  data-testid="room-diag-toggle"
                >
                  上下文诊断
                </button>
              </div>
            </header>

            {/* Lock & External Write Banners */}
            {(activeRoom.writeLock || activeRoom.externalWriteWarning) && (
              <div className="room-banners">
                {activeRoom.writeLock && (() => {
                  const lock = activeRoom.writeLock;
                  const isOtherRoom = lock.roomId !== activeRoom.id;
                  const holderSid = lock.sessionId ?? (!isOtherRoom ? activeRoom.members[lock.roleId]?.sessionId : null);
                  return (
                    <div className={`room-banner ${lock.stalled ? 'is-warn' : 'is-lock'}`} data-testid="room-write-lock-banner">
                      <span>
                        🔒 仓库写锁由 <strong>@{rolesById.get(lock.roleId)?.name ?? lock.roleId}</strong>
                        {isOtherRoom ? `（群聊「${lock.roomTitle ?? '另一大厅'}」）` : ''} 持有
                        {lock.stalled ? '（正在等你处理终端授权/输入，后续写角色已排队）' : '（其他写角色自动串行排队防冲突）'}
                      </span>
                      <div className="room-banner-actions">
                        {isOtherRoom && rooms.some((r) => r.id === lock.roomId) && (
                          <button
                            type="button"
                            className="ghost small"
                            onClick={() => setActiveRoomId(lock.roomId)}
                          >
                            切到持锁群聊
                          </button>
                        )}
                        {lock.stalled && holderSid && (
                          <button
                            type="button"
                            className="ghost small room-term-trigger-needs"
                            onClick={() => openEmbeddedTerminal(holderSid, lock.roleId)}
                            data-testid="room-lock-term-btn"
                          >
                            去终端处理
                          </button>
                        )}
                        <button
                          type="button"
                          className="ghost small"
                          onClick={() => void runRoomAction('release-lock', async () => {
                            const res = await fetch(`/api/rooms/${encodeURIComponent(activeRoom.id)}/release-lock`, {
                              method: 'POST',
                              headers: { 'Content-Type': 'application/json' },
                              body: '{}',
                            });
                            const json = await res.json();
                            if (!res.ok) throw new Error(json.error || '释放写锁失败');
                          })}
                          data-testid="room-release-lock-btn"
                        >
                          强制释放锁
                        </button>
                      </div>
                    </div>
                  );
                })()}
                {activeRoom.externalWriteWarning && (
                  <div className="room-banner is-warn" data-testid="room-external-warn">
                    ⚠ {activeRoom.externalWriteWarning}
                  </div>
                )}
              </div>
            )}

            {/* Shared Timeline */}
            <div
              className="room-timeline"
              ref={timelineRef}
              onScroll={() => {
                const el = timelineRef.current;
                if (!el) return;
                nearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
              }}
              data-testid="room-timeline"
            >
              {messages.length === 0 ? (
                <div className="room-welcome">
                  <div className="room-welcome-title">在下方输入 <code>@</code> 点名成员开始协作</div>
                  <p>示例：<code>先让 @点子王 和 @审查官 并行评估一下方案，再让 @后端大师 实现接口</code></p>
                  <p className="room-welcome-sub">只读角色自动并行提速，可写角色自动受仓库级单写锁串行保护；点击任意 Bot 卡片可展开查看完整工具调用与思考过程。</p>
                </div>
              ) : (
                messages.map((msg) => (
                  <RoomMessageRow
                    key={msg.id}
                    msg={msg}
                    role={msg.roleId ? rolesById.get(msg.roleId) : undefined}
                    roles={roles}
                    cpsHere={checkpointsBySeq.get(msg.seq) ?? []}
                    expandedCheckpoints={expandedCheckpoints}
                    cliTools={cliTools}
                    projectPath={activeProject?.path}
                    privacy={privacy}
                    embeddedSessionId={embeddedTerm?.sessionId}
                    onToggleCheckpoint={handleToggleCheckpoint}
                    onOpenTerminal={openEmbeddedTerminal}
                    onOpenUsageDetail={onOpenUsageDetail}
                    onTriggerSuggested={handleTriggerSuggested}
                  />
                ))
              )}

              {/* Live Executing Bot Process Cards */}
              {liveWorkingMembers.map(({ roleId, state, role }) => {
                if (!role) return null;
                const sid = state.sessionId;
                const stream = sid ? streamStates[sid] : undefined;
                const act = sid ? activityById[sid] : undefined;
                const progress = currentTurnProgress(stream);
                const noteView = progress.note ? (
                  <div className="room-live-note" data-testid={`room-live-note-${roleId}`} data-private="">
                    <StreamMarkdown content={progress.note} projectPath={activeProject?.path} privacy={privacy} />
                  </div>
                ) : null;
                const sess = sid ? sessionsById.get(sid) : undefined;
                return (
                  <div
                    key={`live-${roleId}`}
                    className={`room-live-card ${state.status === 'needs_you' ? 'is-needs' : ''}`}
                    data-testid={`room-live-bot-${roleId}`}
                  >
                    <div className="room-live-head">
                      <RoleAvatarGlyph avatar={role.avatar} color={role.color} size={26} />
                      <strong>@{role.name}</strong>
                      <span className="room-live-status">
                        {state.status === 'needs_you'
                          ? '等待你在终端确认权限 / 回答问题'
                          : act?.summary || '正在思考与执行中…'}
                      </span>
                      <div className="room-live-ops">
                        <button
                          type="button"
                          className="ghost small danger"
                          disabled={busyAction === `stop-${roleId}`}
                          onClick={() => handleStopMember(roleId, role.name)}
                          data-testid={`room-live-stop-${roleId}`}
                          title="单独中止该职位本轮执行（不影响群内其他成员）"
                        >
                          中止
                        </button>
                        {sid && (
                          <button
                            type="button"
                            className={`ghost small ${state.status === 'needs_you' ? 'room-term-trigger-needs' : ''} ${embeddedTerm?.sessionId === sid ? 'on' : ''}`}
                            onClick={() => openEmbeddedTerminal(sid, roleId)}
                            data-testid={`room-live-term-${roleId}`}
                            title={state.status === 'needs_you' ? '在群聊内嵌打开该终端处理授权/提问' : '在群聊内嵌查看该终端'}
                          >
                            {state.status === 'needs_you' ? '去终端处理' : '查看终端'}
                          </button>
                        )}
                      </div>
                    </div>
                    {(progress.earlier.length > 0 || progress.latest || noteView) && (
                      <div className="room-live-steps" data-testid={`room-live-steps-${roleId}`}>
                        {progress.earlier.length > 0 && (
                          <StepGroup
                            blocks={progress.earlier}
                            privacy={privacy}
                            projectPath={activeProject?.path}
                          />
                        )}
                        {!progress.noteAfterLatest && noteView}
                        {progress.latest && (
                          <StepBlockView
                            block={progress.latest}
                            privacy={privacy}
                            projectPath={activeProject?.path}
                          />
                        )}
                        {progress.noteAfterLatest && noteView}
                      </div>
                    )}
                    {stream?.live && (
                      <LiveTail
                        live={stream.live}
                        hasActiveStepTail={!!progress.latest}
                        runningSubagentCount={stream.subagents?.filter((sa) => sa.status === 'running').length ?? 0}
                        privacy={privacy}
                        projectPath={activeProject?.path}
                      />
                    )}
                    {sess?.limit && (
                      <div className="room-alert-danger">⚠ 配额限流：{sess.limit.message}</div>
                    )}
                  </div>
                );
              })}

              <div ref={timelineEndRef} />
            </div>

            {/* Smart @mention Composer */}
            <div className="room-composer-wrap">
              {/* Mention Autocomplete Popup */}
              {mentionQuery && mentionOptions.length > 0 && (
                <div className="room-mention-popup" role="listbox" data-testid="room-mention-popup">
                  {mentionOptions.map((opt, idx) => {
                    const mState = opt.role ? activeRoom.members[opt.role.id] : undefined;
                    const qPct = opt.role ? highestActiveQuotaPct(quota[opt.role.agent], now) : null;
                    return (
                      <button
                        key={opt.key}
                        type="button"
                        role="option"
                        aria-selected={idx === mentionIdx}
                        className={`room-mention-opt ${idx === mentionIdx ? 'on' : ''}`}
                        onMouseDown={(e) => { e.preventDefault(); applyMention(opt.insert); }}
                        data-testid={`room-mention-opt-${opt.key}`}
                      >
                        {opt.role ? (
                          <RoleAvatarGlyph avatar={opt.role.avatar} color={opt.role.color} size={24} />
                        ) : (
                          <span className="room-mention-group-icon">⚡</span>
                        )}
                        <div className="room-mention-info">
                          <div className="room-mention-top">
                            <strong>{opt.label}</strong>
                            {opt.role && (
                              <span className={`role-perm-tag ${opt.role.readOnly ? 'is-ro' : 'is-rw'}`}>
                                {opt.role.readOnly ? '只读' : '可写'}
                              </span>
                            )}
                            {opt.role && (
                              <span className="room-mention-cli">
                                {opt.role.model ? `${opt.role.model} · ` : ''}{opt.role.reasoningEffort ? `推理:${opt.role.reasoningEffort} · ` : ''}{agentLabel(opt.role.agent, cliTools)}
                              </span>
                            )}
                            {mState?.status === 'working' && <span className="room-pill is-work">忙</span>}
                            {qPct !== null && qPct >= 85 && (
                              <span className={`room-pill ${qPct >= 95 ? 'is-crit' : 'is-warn'}`}>额度 {Math.round(qPct)}%</span>
                            )}
                          </div>
                          <div className="room-mention-desc">{opt.desc}</div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}

              {/* Live Dispatch Plan Preview */}
              {(dispatchPlan.parallelRo.length > 0 || dispatchPlan.serialWrite.length > 0) && (
                <div className="room-dispatch-preview" data-testid="room-dispatch-preview">
                  {dispatchPlan.parallelRo.length > 0 && (
                    <span className="room-plan-seg is-ro">
                      ⚡ 并行（只读）：{dispatchPlan.parallelRo.map((r) => `@${r.name}`).join('、')}
                    </span>
                  )}
                  {dispatchPlan.serialWrite.length > 0 && (
                    <span className="room-plan-seg is-rw">
                      🔒 串行（写锁保护）：{dispatchPlan.serialWrite.map((r) => `@${r.name}`).join(' → ')}
                    </span>
                  )}
                </div>
              )}

              {attachments.length > 0 && (
                <div className="room-attach-row">
                  {attachments.map((a, i) => (
                    <span key={`${a}-${i}`} className="room-att-chip">
                      📎 {a}
                      <button
                        type="button"
                        onClick={() => setAttachmentsByRoom((prev) => ({
                          ...prev,
                          [activeRoom.id]: (prev[activeRoom.id] ?? []).filter((_, idx) => idx !== i),
                        }))}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              )}

              {activeRoom.archived ? (
                <div className="room-archived-banner" data-testid="room-archived-banner">
                  <span>该群聊大厅已归档（历史记录只读保留）。取消归档后可继续发言。</span>
                  <button
                    type="button"
                    className="ghost small"
                    onClick={() => void runRoomAction('unarchive-room', async () => {
                      const res = await fetch(`/api/rooms/${encodeURIComponent(activeRoom.id)}`, {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ archived: false }),
                      });
                      const json = await res.json();
                      if (!res.ok) throw new Error(json.error || '取消归档失败');
                      onNotice(`已恢复归档群聊「${activeRoom.title}」`);
                    })}
                  >
                    取消归档
                  </button>
                </div>
              ) : (
                <div className="room-composer-box">
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    hidden
                    onChange={(e) => void handleUploadFiles(e.target.files)}
                  />
                  <button
                    type="button"
                    className="ghost icon-btn"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={uploading || sending}
                    title="上传附件（完整路径将随上下文送达被 @ 的角色）"
                  >
                    +
                  </button>
                  <textarea
                    ref={textareaRef}
                    className="room-textarea"
                    rows={2}
                    value={input}
                    disabled={sending}
                    onChange={(e) => handleInputChange(e.target.value)}
                    onKeyDown={handleComposerKeyDown}
                    placeholder="输入消息，键入 @ 选择职位（如：让 @点子王 出方案，后端交给 @后端大师，最后 @审查官 评审）"
                    data-testid="room-composer-input"
                  />
                  <button
                    type="button"
                    className="primary room-send-btn"
                    disabled={sending || (!input.trim() && attachments.length === 0)}
                    onClick={() => void handleSend()}
                    data-testid="room-send-btn"
                  >
                    {sending ? '派发中…' : '发送'}
                  </button>
                </div>
              )}
            </div>
          </section>

          {/* Embedded Inline Terminal Split Pane (stays inside RoomHall tab) */}
          {embeddedTerm && (
            <>
              <div
                className="room-term-resizer"
                data-testid="room-term-resizer"
                role="separator"
                aria-orientation="vertical"
                aria-valuenow={Math.round(effectiveTermWidthPct)}
                title="拖动调整内嵌终端宽度，双击恢复对半"
                onDoubleClick={() => {
                  setTermWide(false);
                  setTermSplitPct(50);
                }}
                onPointerDown={(e) => {
                  e.preventDefault();
                  const el = e.currentTarget;
                  const ws = workspaceRef.current;
                  if (!ws) return;
                  el.setPointerCapture(e.pointerId);
                  const move = (ev: PointerEvent) => {
                    const rect = ws.getBoundingClientRect();
                    const diagEl = ws.querySelector<HTMLElement>('.room-diag-rail');
                    const diagW = diagEl ? diagEl.getBoundingClientRect().width : 0;
                    const availW = Math.max(320, rect.width - diagW);
                    const rightEdge = rect.right - diagW;
                    const pct = ((rightEdge - ev.clientX) / availW) * 100;
                    setTermWide(false);
                    setTermSplitPct(Math.max(30, Math.min(78, Math.round(pct * 10) / 10)));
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
              <RoomTerminalPane
                sessionId={embeddedTerm.sessionId}
                session={sessionsById.get(embeddedTerm.sessionId)}
                role={embeddedTermRole}
                memberStatus={embeddedTermMemberStatus}
                cliTools={cliTools}
                activeMembers={terminalMemberOptions}
                wide={termWide}
                widthPct={effectiveTermWidthPct}
                onToggleWide={() => setTermWide((v) => !v)}
                onSelectSession={(sid, rid) => setEmbeddedTerm({ sessionId: sid, roleId: rid })}
                onClose={closeEmbeddedTerminal}
              />
            </>
          )}

          {/* Right Context Diagnostics & Compaction Rail */}
          {showDiagRail && (
            <aside className="room-diag-rail" data-testid="room-diag-rail">
              <div className="room-diag-head">
                <strong>上下文诊断与压缩</strong>
                <button
                  type="button"
                  className="ghost small"
                  onClick={() => void loadDiagnostics(activeRoom.id)}
                  disabled={diagLoading}
                >
                  {diagLoading ? '扫描中…' : '刷新'}
                </button>
              </div>

              {/* Room Public History Context Card */}
              <div className={`room-diag-card is-${diagnostics?.roomHealth ?? 'healthy'}`} data-testid="room-public-context-card">
                <div className="room-diag-card-top">
                  <span>群聊公共上下文</span>
                  <span className={`room-health-badge is-${diagnostics?.roomHealth ?? 'healthy'}`}>
                    {diagnostics?.roomHealth === 'critical' ? '高危' : diagnostics?.roomHealth === 'warn' ? '需关注' : '健康'}
                  </span>
                </div>
                <div className="room-diag-metrics">
                  <div>
                    <span className="k">未压缩消息</span>
                    <strong>{diagnostics?.uncompactedCount ?? messages.length} 条</strong>
                  </div>
                  <div>
                    <span className="k">估算 Token</span>
                    <strong>{fmtTokens(diagnostics?.uncompactedTokens ?? 0)}</strong>
                  </div>
                  <div>
                    <span className="k">总历史</span>
                    <strong>{diagnostics?.totalMessagesCount ?? messages.length} 条</strong>
                  </div>
                </div>
                {diagnostics?.recommendRoomCompact && (
                  <div className="room-diag-tip is-warn">
                    未压缩历史较长，建议压缩生成 Checkpoint，避免新成员冷启动或重置接力时灌入过多 Token。
                  </div>
                )}
                <div className="room-diag-btn-row">
                  <button
                    type="button"
                    className="ghost small"
                    disabled={busyAction === 'compact-det'}
                    onClick={() => void runRoomAction('compact-det', async () => {
                      const res = await fetch(`/api/rooms/${encodeURIComponent(activeRoom.id)}/compact`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ keepRecent: 6, useAi: false }),
                      });
                      const json = await res.json();
                      if (!res.ok) throw new Error(json.error || '压缩失败');
                      onNotice('已生成规则结构化压缩摘要');
                      void loadDiagnostics(activeRoom.id, true);
                    })}
                    data-testid="room-diag-compact-det"
                  >
                    规则压缩
                  </button>
                  <button
                    type="button"
                    className="ghost small"
                    disabled={busyAction === 'compact-ai'}
                    onClick={() => void runRoomAction('compact-ai', async () => {
                      const res = await fetch(`/api/rooms/${encodeURIComponent(activeRoom.id)}/compact`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ keepRecent: 6, useAi: true }),
                      });
                      const json = await res.json();
                      if (!res.ok) throw new Error(json.error || 'AI 压缩失败');
                      onNotice('已完成 AI 精炼上下文压缩');
                      void loadDiagnostics(activeRoom.id, true);
                    })}
                    data-testid="room-diag-compact-ai"
                  >
                    AI 精炼压缩
                  </button>
                </div>
              </div>

              {/* Per-Bot Context & Anomaly Diagnostics */}
              <div className="room-diag-section-title">各职位上下文健康与配额</div>
              {(diagnostics?.members ?? []).map((md) => {
                const liveCtx = (md.sessionId ? contextById[md.sessionId] : undefined) ?? md.context;
                const total = liveCtx ? Math.max(1, liveCtx.contextWindowSize) : 0;
                const cachedPct = liveCtx ? Math.min(100, (liveCtx.cachedTokens / total) * 100) : 0;
                const uncachedPct = liveCtx ? Math.min(100 - cachedPct, (liveCtx.uncachedTokens / total) * 100) : 0;
                const usedPct = liveCtx ? Math.round(liveCtx.usedPercent) : 0;
                const qPct = highestActiveQuotaPct(md.quota ?? quota[md.agent], now);

                return (
                  <div key={md.roleId} className={`room-diag-card is-${md.health}`} data-testid={`room-diag-member-${md.roleId}`}>
                    <div className="room-diag-card-top">
                      <span className="room-diag-role">
                        <AgentIcon agent={md.agent} fallbackAgent={quotaVendorOf(md.agent, cliTools)} />
                        <strong>@{md.roleName}</strong>
                        <span className="room-diag-agent">{agentLabel(md.agent, cliTools)}</span>
                      </span>
                      <span className={`room-health-badge is-${md.health}`}>
                        {md.health === 'critical' ? '高危' : md.health === 'warn' ? '需关注' : '正常'}
                      </span>
                    </div>

                    {liveCtx ? (
                      <>
                        <div className="room-ctx-line">
                          <span>窗口已用 <strong>{usedPct}%</strong></span>
                          <span>{fmtTokens(liveCtx.usedTokens)} / {fmtTokens(liveCtx.contextWindowSize)}</span>
                        </div>
                        <div className="ctx-bar" aria-hidden="true">
                          <span className="ctx-seg-cached" style={{ width: `${cachedPct}%` }} />
                          <span className="ctx-seg-uncached" style={{ width: `${uncachedPct}%` }} />
                        </div>
                        <div className="room-ctx-sub">
                          <span>缓存命中 {fmtPct(liveCtx.cacheHitRate)}</span>
                          <span>待同步增量 {md.pendingDeltaCount} 条</span>
                        </div>
                      </>
                    ) : (
                      <div className="room-ctx-empty">
                        尚未激活或未采集到窗口数据（待同步消息 {md.pendingDeltaCount} 条）
                      </div>
                    )}

                    <div className="room-diag-meta-row">
                      <span>累计 {fmtTokens(md.totalTokens)} tok</span>
                      {qPct !== null && (
                        <span className={qPct >= 95 ? 'is-crit-txt' : qPct >= 85 ? 'is-warn-txt' : ''}>
                          额度已用 {Math.round(qPct)}%
                        </span>
                      )}
                    </div>

                    {md.anomalies.length > 0 && (
                      <div className="room-anomaly-list">
                        {md.anomalies.slice(0, 3).map((a) => (
                          <div key={a.id} className={`room-anomaly-pill is-${a.severity}`} title={`${a.summary}\n建议：${a.suggestion}`}>
                            {a.severity === 'high' ? '🔴' : '🟡'} {a.title}
                          </div>
                        ))}
                      </div>
                    )}

                    {md.recommendations.length > 0 && (
                      <div className="room-diag-tip">{md.recommendations[0]}</div>
                    )}

                    <div className="room-diag-btn-row">
                      {(md.status === 'working' || md.status === 'needs_you' || md.status === 'queued') && (
                        <button
                          type="button"
                          className="ghost small danger"
                          disabled={busyAction === `stop-${md.roleId}`}
                          onClick={() => handleStopMember(md.roleId, md.roleName)}
                          data-testid={`room-member-stop-${md.roleId}`}
                          title="单独中止该职位本轮执行并释放其写锁"
                        >
                          中止
                        </button>
                      )}
                      {md.sessionId && (
                        <button
                          type="button"
                          className={`ghost small ${embeddedTerm?.sessionId === md.sessionId ? 'on' : ''}`}
                          onClick={() => openEmbeddedTerminal(md.sessionId!, md.roleId)}
                          data-testid={`room-member-term-${md.roleId}`}
                          title="在当前群聊右侧内嵌查看并操作该职位终端"
                        >
                          查看终端
                        </button>
                      )}
                      <button
                        type="button"
                        className="ghost small"
                        disabled={md.supportsCompact === false || !md.sessionId || md.status === 'working' || md.status === 'needs_you' || md.status === 'exited' || busyAction === `c-${md.roleId}`}
                        title={md.supportsCompact === false ? `${md.agent} 暂不支持原生 /compact，请使用无损重置` : '发送原生 /compact 指令压缩当前会话'}
                        onClick={() => void runRoomAction(`c-${md.roleId}`, async () => {
                          const res = await fetch(`/api/rooms/${encodeURIComponent(activeRoom.id)}/members/${encodeURIComponent(md.roleId)}/compact`, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: '{}',
                          });
                          const json = await res.json();
                          if (!res.ok) throw new Error(json.error || '发送 /compact 失败');
                          onNotice(json.message || '已发送 /compact');
                        })}
                        data-testid={`room-member-compact-${md.roleId}`}
                      >
                        /compact
                      </button>
                      <button
                        type="button"
                        className="ghost small"
                        disabled={md.status === 'working' || busyAction === `r-${md.roleId}`}
                        onClick={() => void runRoomAction(`r-${md.roleId}`, async () => {
                          const res = await fetch(`/api/rooms/${encodeURIComponent(activeRoom.id)}/members/${encodeURIComponent(md.roleId)}/reset`, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: '{}',
                          });
                          const json = await res.json();
                          if (!res.ok) throw new Error(json.error || '重置失败');
                          onNotice(`@${md.roleName} 已无损重置，历史用量已完整保留`);
                          void loadDiagnostics(activeRoom.id, true);
                        })}
                        data-testid={`room-member-reset-${md.roleId}`}
                        title="归档旧会话（完整保留历史用量），下次 @ 时用精简摘要重启全新低水位上下文"
                      >
                        无损重置
                      </button>
                      {md.taskId && (
                        <button
                          type="button"
                          className="ghost small"
                          onClick={() => onOpenUsageDetail(md.taskId!)}
                          data-testid={`room-member-usage-${md.roleId}`}
                        >
                          用量详情
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}

              {/* Quick Anti-Loop Guard Controls */}
              <div className="room-diag-section-title">防死循环与隔离护栏</div>
              <div className="room-diag-card">
                <label className="room-guard-toggle">
                  <input
                    type="checkbox"
                    checked={activeRoom.guard.allowAgentHandoff}
                    onChange={(e) => void handleUpdateGuardQuick({ allowAgentHandoff: e.target.checked })}
                    data-testid="room-guard-handoff-toggle"
                  />
                  <span>允许 Bot 通过 <code>[[HANDOFF:@角色]]</code> 自动接力</span>
                </label>
                <div className="room-guard-facts">
                  <span>最大链式跳数：{activeRoom.guard.maxChainHops}（硬上限 4）</span>
                  <span>单触发回合上限：{activeRoom.guard.maxTurnsPerTrigger}（硬上限 8）</span>
                  <span>环路检测 / 自 @ 屏蔽 / 仓库单写锁：始终开启</span>
                </div>
              </div>
            </aside>
          )}
        </div>
      )}

      {/* Create Room Modal */}
      {showCreateModal && (
        <div className="modal-back" role="dialog" aria-modal="true" onClick={() => setShowCreateModal(false)}>
          <div className="modal room-modal" onClick={(e) => e.stopPropagation()} data-testid="room-create-modal">
            <h3>新建多 Agent 共享群聊大厅</h3>
            <div className="role-form">
              <label>
                <span>归属项目（强隔离边界）</span>
                <select
                  value={newRoomProjectId}
                  onChange={(e) => setNewRoomProjectId(e.target.value)}
                  data-testid="room-create-project"
                >
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>{p.name}</option>
                  ))}
                </select>
              </label>
              <label>
                <span>群聊名称（留空自动命名）</span>
                <input
                  value={newRoomTitle}
                  onChange={(e) => setNewRoomTitle(e.target.value)}
                  placeholder="如：UI 重构与接口联调大厅"
                  data-testid="room-create-title"
                />
              </label>
              <div>
                <div className="room-modal-sub">勾选加入群聊的职位成员（{newRoomRoleIds.length} 位已选）</div>
                <div className="room-role-checklist">
                  {roles.map((r) => {
                    const checked = newRoomRoleIds.includes(r.id);
                    return (
                      <label key={r.id} className={`room-role-check ${checked ? 'on' : ''}`}>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() =>
                            setNewRoomRoleIds((prev) =>
                              checked ? prev.filter((x) => x !== r.id) : [...prev, r.id],
                            )
                          }
                        />
                        <RoleAvatarGlyph avatar={r.avatar} color={r.color} size={22} />
                        <span>@{r.name}</span>
                        <span className="room-member-cli-ico" title={agentLabel(r.agent, cliTools)}>
                          <AgentIcon agent={r.agent} fallbackAgent={quotaVendorOf(r.agent, cliTools)} />
                        </span>
                        <span className={`role-perm-tag ${r.readOnly ? 'is-ro' : 'is-rw'}`}>{r.readOnly ? '只读' : '可写'}</span>
                      </label>
                    );
                  })}
                </div>
              </div>
              {createErr && <div className="form-err">{createErr}</div>}
            </div>
            <div className="modal-actions">
              <button type="button" className="ghost" disabled={creatingRoom} onClick={() => setShowCreateModal(false)}>取消</button>
              <button type="button" className="primary" disabled={creatingRoom} onClick={() => void handleCreateRoom()} data-testid="room-create-submit">
                {creatingRoom ? '创建中…' : '创建群聊大厅'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Room Settings Modal */}
      {showRoomSettings && activeRoom && editGuard && (
        <div className="modal-back" role="dialog" aria-modal="true" onClick={() => setShowRoomSettings(false)}>
          <div className="modal room-modal" onClick={(e) => e.stopPropagation()} data-testid="room-settings-modal">
            <h3>群聊设置与防护策略</h3>
            <div className="role-form">
              <label>
                <span>群聊名称</span>
                <input value={editTitle} onChange={(e) => setEditTitle(e.target.value)} />
              </label>
              <div>
                <div className="room-modal-sub">群聊成员（{editRoleIds.length} 位）</div>
                <div className="room-role-checklist">
                  {roles.map((r) => {
                    const checked = editRoleIds.includes(r.id);
                    return (
                      <label key={r.id} className={`room-role-check ${checked ? 'on' : ''}`}>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() =>
                            setEditRoleIds((prev) =>
                              checked ? prev.filter((x) => x !== r.id) : [...prev, r.id],
                            )
                          }
                        />
                        <span>@{r.name}</span>
                        <span className={`role-perm-tag ${r.readOnly ? 'is-ro' : 'is-rw'}`}>{r.readOnly ? '只读' : '可写'}</span>
                      </label>
                    );
                  })}
                </div>
              </div>
              <div className="role-form-row">
                <label>
                  <span>最大链式跳数（0–4）</span>
                  <input
                    type="number"
                    min={0}
                    max={4}
                    value={editGuard.maxChainHops}
                    onChange={(e) => setEditGuard((g) => g && { ...g, maxChainHops: Number(e.target.value) })}
                  />
                </label>
                <label>
                  <span>单触发最大回合数（1–8）</span>
                  <input
                    type="number"
                    min={1}
                    max={8}
                    value={editGuard.maxTurnsPerTrigger}
                    onChange={(e) => setEditGuard((g) => g && { ...g, maxTurnsPerTrigger: Number(e.target.value) })}
                  />
                </label>
              </div>
              <div className="role-form-row">
                <label>
                  <span>上下文告警阈值（%）</span>
                  <input
                    type="number"
                    min={40}
                    max={95}
                    value={editGuard.autoCompactThresholdPct}
                    onChange={(e) => setEditGuard((g) => g && { ...g, autoCompactThresholdPct: Number(e.target.value) })}
                  />
                </label>
                <label>
                  <span>同角色非人类触发冷却（ms）</span>
                  <input
                    type="number"
                    min={0}
                    max={60000}
                    step={500}
                    value={editGuard.cooldownMs}
                    onChange={(e) => setEditGuard((g) => g && { ...g, cooldownMs: Number(e.target.value) })}
                  />
                </label>
              </div>
            </div>
            <div className="modal-actions">
              <button
                type="button"
                className="ghost"
                disabled={busyAction === 'archive-room'}
                onClick={() => void runRoomAction('archive-room', async () => {
                  const nextArchived = !activeRoom.archived;
                  const res = await fetch(`/api/rooms/${encodeURIComponent(activeRoom.id)}`, {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ archived: nextArchived }),
                  });
                  const json = await res.json();
                  if (!res.ok) throw new Error(json.error || '操作失败');
                  setShowRoomSettings(false);
                  onNotice(nextArchived ? `已归档群聊「${activeRoom.title}」` : `已恢复群聊「${activeRoom.title}」`);
                })}
                data-testid="room-archive-btn"
              >
                {activeRoom.archived ? '取消归档' : '归档群聊'}
              </button>
              {confirmDeleteRoom ? (
                <>
                  <button
                    type="button"
                    className="ghost danger"
                    disabled={busyAction === 'delete-room'}
                    onClick={() => void runRoomAction('delete-room', async () => {
                      const res = await fetch(`/api/rooms/${encodeURIComponent(activeRoom.id)}`, { method: 'DELETE' });
                      if (!res.ok) throw new Error('删除群聊失败');
                      setConfirmDeleteRoom(false);
                      setShowRoomSettings(false);
                      onNotice(`已删除群聊「${activeRoom.title}」`);
                    })}
                    data-testid="room-delete-confirm-btn"
                  >
                    确认永久删除？
                  </button>
                  <button type="button" className="ghost" onClick={() => setConfirmDeleteRoom(false)}>
                    放弃删除
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="ghost danger"
                  onClick={() => setConfirmDeleteRoom(true)}
                  data-testid="room-delete-btn"
                >
                  删除群聊
                </button>
              )}
              <div style={{ flex: 1 }} />
              <button type="button" className="ghost" onClick={() => { setConfirmDeleteRoom(false); setShowRoomSettings(false); }}>取消</button>
              <button type="button" className="primary" onClick={() => void handleSaveRoomSettings()}>保存</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
