import { memo, useState } from 'react';
import type { StreamBlock } from '../../../shared/protocol.ts';
import { fmtBlockTime, redactLocalPaths } from './format.ts';
import { useCopy } from './useCopy.ts';

export type ErrorStreamBlock = Extract<StreamBlock, { kind: 'error' }>;

export const ErrorBlock = memo(function ErrorBlock({
  block,
  isLatest,
  working,
  exited,
  canContinue,
  continuing,
  privacy,
  onContinue,
  onOpenTerminal,
}: {
  block: ErrorStreamBlock;
  isLatest: boolean;
  working: boolean;
  exited: boolean;
  canContinue: boolean;
  continuing: boolean;
  privacy: boolean;
  onContinue?: () => void;
  onOpenTerminal: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const { copied, copy } = useCopy();

  const summary = privacy ? redactLocalPaths(block.summary) : block.summary;
  const detail = block.detail ? (privacy ? redactLocalPaths(block.detail) : block.detail) : '';
  const timeText = fmtBlockTime(block.at);
  const isInterrupted = block.severity === 'interrupted';

  // Transient error that recovered automatically within the same turn: keep compact & unobtrusive.
  if (block.recovered) {
    const label = block.attempts && block.attempts > 1
      ? `中途出现异常，已重试 ${block.attempts} 次并自动恢复`
      : '中途出现短暂异常，已自动恢复';
    return (
      <div className="sv-error-recovered" data-testid="sv-error-recovered">
        <button
          type="button"
          className="sv-error-recovered-head"
          aria-expanded={expanded}
          onClick={() => detail && setExpanded((v) => !v)}
          disabled={!detail}
        >
          <span className="sv-error-recovered-dot" aria-hidden="true" />
          <span className="sv-error-recovered-label">{label}</span>
          {timeText && <span className="sv-error-time">{timeText}</span>}
          {detail && (
            <svg className={`sv-chev ${expanded ? 'on' : ''}`} viewBox="0 0 16 16" aria-hidden="true">
              <path d="M4 6l4 4 4-4" />
            </svg>
          )}
        </button>
        {expanded && detail && (
          <div className="sv-error-detail-box" data-testid="sv-error-detail">
            <pre className="sv-error-pre" data-private="">{detail}</pre>
          </div>
        )}
      </div>
    );
  }

  const showActions = isLatest && !working;
  const badgeText = isInterrupted
    ? '已中断'
    : block.attempts && block.attempts > 1
      ? `重试 ${block.attempts} 次后中断`
      : '任务已中断';

  return (
    <div
      className={`sv-error-card ${isInterrupted ? 'is-interrupted' : 'is-error'} ${isLatest && !working ? 'is-latest' : ''}`}
      data-testid="sv-error"
      data-severity={block.severity}
      role="alert"
    >
      <div className="sv-error-head">
        <span className="sv-error-icon" aria-hidden="true">
          {isInterrupted ? '■' : '▲'}
        </span>
        <span className="sv-error-summary" data-private="">{summary}</span>
        <span className="sv-error-badge">{badgeText}</span>
        {timeText && <span className="sv-error-time">{timeText}</span>}
      </div>

      {detail && (
        <div className="sv-error-detail-row">
          <button
            type="button"
            className="sv-error-detail-toggle"
            data-testid="sv-error-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? '收起错误详情' : '查看错误详情'}
          </button>
          {expanded && (
            <button
              type="button"
              className={`sv-error-detail-toggle ${copied ? 'is-ok' : ''}`}
              onClick={() => void copy(detail)}
            >
              {copied ? '已复制' : '复制'}
            </button>
          )}
        </div>
      )}

      {expanded && detail && (
        <div className="sv-error-detail-box" data-testid="sv-error-detail">
          <pre className="sv-error-pre" data-private="">{detail}</pre>
        </div>
      )}

      {showActions && (
        <div className="sv-error-actions">
          {!exited && onContinue && (
            <button
              type="button"
              className="sv-error-btn is-primary"
              data-testid="sv-error-continue"
              disabled={!canContinue || continuing}
              title={canContinue ? '向当前会话发送「继续」以重试未完成步骤' : '请先处理终端里的未发送内容或授权提示'}
              onClick={onContinue}
            >
              {continuing ? '正在继续…' : '继续任务'}
            </button>
          )}
          <button
            type="button"
            className="sv-error-btn"
            data-testid="sv-error-terminal"
            onClick={onOpenTerminal}
          >
            查看终端
          </button>
        </div>
      )}
    </div>
  );
});
