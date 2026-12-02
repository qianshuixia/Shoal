import { useRef, type ReactNode } from 'react';
import type { AgentKind, CliToolInfo } from '../../shared/protocol.ts';
import { agentLabel, quotaVendorOf } from '../../shared/protocol.ts';
import { AgentIcon, agentShortLabel } from './agentIcons.tsx';

export interface AgentTilePickerProps {
  agents: AgentKind[];
  cliTools?: CliToolInfo[];
  value: AgentKind | null;
  onChange(agent: AgentKind | null): void;
  /** Optional agent highlighted with a subtle dot in the top-right corner (e.g. last used). */
  badgeAgent?: AgentKind;
  badgeTitle?: string;
  /** Allow clicking the currently selected tile again to deselect (value becomes null). */
  allowClear?: boolean;
  disabled?: boolean;
  compact?: boolean;
  testId?: string;
  ariaLabel?: string;
  /** Optional secondary badge below the short name (e.g. compact quota pill). */
  renderMeta?: (agent: AgentKind) => ReactNode;
}

export function AgentTilePicker({
  agents,
  cliTools,
  value,
  onChange,
  badgeAgent,
  badgeTitle = '上次使用',
  allowClear = false,
  disabled = false,
  compact = false,
  testId,
  ariaLabel = '选择启动工具',
  renderMeta,
}: AgentTilePickerProps) {
  const groupRef = useRef<HTMLDivElement>(null);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (disabled || agents.length === 0) return;
    let delta = 0;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') delta = 1;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') delta = -1;
    if (!delta) return;
    e.preventDefault();
    const curIdx = value ? agents.indexOf(value) : -1;
    const nextIdx = curIdx < 0
      ? (delta > 0 ? 0 : agents.length - 1)
      : (curIdx + delta + agents.length) % agents.length;
    const nextAgent = agents[nextIdx];
    onChange(nextAgent);
    const buttons = groupRef.current?.querySelectorAll<HTMLButtonElement>('button[data-agent]');
    buttons?.[nextIdx]?.focus();
  };

  return (
    <div
      ref={groupRef}
      className={`agent-tiles${compact ? ' compact' : ''}`}
      role="radiogroup"
      aria-label={ariaLabel}
      data-testid={testId}
      data-value={value ?? ''}
      onKeyDown={handleKeyDown}
    >
      {agents.map((a) => {
        const selected = value === a;
        const fullLabel = agentLabel(a, cliTools);
        const shortLabel = agentShortLabel(a, cliTools);
        const hasBadge = badgeAgent === a;
        const title = hasBadge ? `${fullLabel}（${badgeTitle}）` : fullLabel;
        return (
          <button
            key={a}
            type="button"
            role="radio"
            aria-checked={selected}
            disabled={disabled}
            className={`agent-tile${selected ? ' on' : ''}`}
            data-testid={testId ? `${testId}-option` : 'agent-tile'}
            data-agent={a}
            title={title}
            onClick={() => {
              if (disabled) return;
              if (selected && allowClear) onChange(null);
              else onChange(a);
            }}
          >
            {hasBadge && <span className="agent-tile-dot" aria-hidden="true" />}
            <span className="agent-tile-ico">
              <AgentIcon agent={a} fallbackAgent={quotaVendorOf(a, cliTools)} />
            </span>
            <span className="agent-tile-name">{shortLabel}</span>
            {renderMeta && <span className="agent-tile-meta">{renderMeta(a)}</span>}
          </button>
        );
      })}
    </div>
  );
}
