import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import type { BotRole, CliToolInfo, RoomMemberStatus, SessionInfo } from '../../shared/protocol.ts';
import { agentLabel } from '../../shared/protocol.ts';
import { AgentIcon } from './agentIcons.tsx';
import { RoleAvatarGlyph } from './RoleRegistry.tsx';
import {
  attach,
  detach,
  fitEntry,
  focusOnly,
  isReplayEmpty,
  requestReplay,
  subscribeReplayEmpty,
} from './terms.ts';
import { send } from './ws.ts';

export interface RoomTerminalMemberOption {
  roleId: string;
  role: BotRole;
  sessionId: string;
  status: RoomMemberStatus;
}

export interface RoomTerminalPaneProps {
  sessionId: string;
  session?: SessionInfo;
  role?: BotRole;
  memberStatus?: RoomMemberStatus;
  cliTools?: CliToolInfo[];
  activeMembers: RoomTerminalMemberOption[];
  wide: boolean;
  widthPct: number;
  onToggleWide(): void;
  onSelectSession(sessionId: string, roleId?: string): void;
  onClose(): void;
}

const STATUS_LABEL: Record<string, string> = {
  needs_you: '等你处理',
  working: '执行中',
  queued: '排队中',
  idle: '空闲',
  exited: '已结束',
  error: '异常',
};

export function RoomTerminalPane({
  sessionId,
  session,
  role,
  memberStatus,
  cliTools,
  activeMembers,
  wide,
  widthPct,
  onToggleWide,
  onSelectSession,
  onClose,
}: RoomTerminalPaneProps) {
  const bodyRef = useRef<HTMLDivElement>(null);

  const exited = session?.status === 'exited' || memberStatus === 'exited';
  const effectiveStatus = exited ? 'exited' : (memberStatus ?? (session?.status === 'needs_you' ? 'needs_you' : session?.status === 'working' ? 'working' : 'idle'));

  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body || !sessionId) return;
    attach(sessionId, body);
    let resizeRaf = 0;
    const ro = new ResizeObserver(() => {
      if (resizeRaf) return;
      resizeRaf = requestAnimationFrame(() => {
        resizeRaf = 0;
        fitEntry(sessionId);
      });
    });
    ro.observe(body);
    const raf = requestAnimationFrame(() => {
      fitEntry(sessionId);
      focusOnly(sessionId);
    });
    return () => {
      ro.disconnect();
      if (resizeRaf) cancelAnimationFrame(resizeRaf);
      cancelAnimationFrame(raf);
      detach(sessionId, body);
    };
  }, [sessionId]);

  useEffect(() => {
    if (sessionId && exited) requestReplay(sessionId);
  }, [sessionId, exited]);

  const noReplay = useSyncExternalStore(
    subscribeReplayEmpty,
    () => !!sessionId && isReplayEmpty(sessionId),
  );

  const sendEsc = () => {
    if (!sessionId || exited) return;
    send({ t: 'in', id: sessionId, d: '\x1b' });
    focusOnly(sessionId);
  };

  return (
    <aside
      className="room-term-pane"
      style={{ width: `${widthPct}%` }}
      data-testid="room-term-pane"
      data-session-id={sessionId}
    >
      <header className="room-term-head">
        <div className="room-term-title">
          {role && <RoleAvatarGlyph avatar={role.avatar} color={role.color} size={22} />}
          <strong className="room-term-name" data-testid="room-term-role">
            {role ? `@${role.name}` : '内嵌终端'}
          </strong>
          {(role?.agent ?? session?.agent) && (
            <span className="room-cli-mini">
              <AgentIcon agent={(role?.agent ?? session?.agent)!} />
              {agentLabel((role?.agent ?? session?.agent)!, cliTools)}
            </span>
          )}
          <span className={`room-term-status is-${effectiveStatus}`} data-testid="room-term-status">
            {STATUS_LABEL[effectiveStatus] ?? effectiveStatus}
          </span>
        </div>
        <div className="room-term-ops">
          {!exited && (
            <button
              type="button"
              className="ghost small"
              onClick={sendEsc}
              title="向当前内嵌终端发送 Esc 键（取消或中断当前提示）"
              data-testid="room-term-esc"
            >
              发送 Esc
            </button>
          )}
          <button
            type="button"
            className={`ghost small ${wide ? 'on' : ''}`}
            onClick={onToggleWide}
            title={wide ? '还原终端宽度' : '加宽内嵌终端面板'}
            data-testid="room-term-wide"
          >
            {wide ? '还原' : '加宽'}
          </button>
          <button
            type="button"
            className="ghost small"
            onClick={onClose}
            title="收起内嵌终端（不关闭后台会话）"
            data-testid="room-term-close"
          >
            收起
          </button>
        </div>
      </header>

      {/* Fixed-height member switcher strip so xterm container height never shifts dynamically */}
      <div className="room-term-tabs" data-testid="room-term-tabs">
        {activeMembers.map((m) => {
          const active = m.sessionId === sessionId;
          return (
            <button
              key={m.roleId}
              type="button"
              className={`room-term-tab is-${m.status} ${active ? 'on' : ''}`}
              onClick={() => {
                if (active) focusOnly(m.sessionId);
                else onSelectSession(m.sessionId, m.roleId);
              }}
              data-testid={`room-term-tab-${m.roleId}`}
              title={`切换到 @${m.role.name} 的终端`}
            >
              <span
                className="room-member-dot"
                style={{
                  background:
                    m.status === 'working'
                      ? 'var(--work)'
                      : m.status === 'needs_you'
                        ? 'var(--signal)'
                        : m.role.color,
                }}
              />
              <span>@{m.role.name}</span>
              {m.status === 'needs_you' && <span className="room-term-tab-badge is-warn">等你</span>}
              {m.status === 'working' && <span className="room-term-tab-badge">运行</span>}
            </button>
          );
        })}
        <span className="room-term-hint">
          {effectiveStatus === 'needs_you'
            ? '可直接键入确认或按方向键 / 回车处理'
            : exited
              ? '历史会话回放（只读）'
              : '实时内嵌终端，无需离开群聊'}
        </span>
      </div>

      <div className="room-term-stage">
        <div
          className="room-term-body"
          ref={bodyRef}
          data-testid="room-term-body"
          onMouseDown={(e) => {
            if (sessionId && e.target === e.currentTarget) focusOnly(sessionId);
          }}
        />
        {exited && noReplay && (
          <div className="room-term-empty" data-testid="room-term-empty">
            该历史会话已结束，且没有保留终端回放输出。
          </div>
        )}
      </div>
    </aside>
  );
}
