import { memo, useState } from 'react';
import type { StreamBlock } from '../../../shared/protocol.ts';
import { fmtBlockTime, redactLocalPaths } from './format.ts';
import { useCopy } from './useCopy.ts';

export type CompactStreamBlock = Extract<StreamBlock, { kind: 'compact' }>;

export const CompactDivider = memo(function CompactDivider({
  block,
  privacy,
}: {
  block: CompactStreamBlock;
  privacy: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const { copied, copy } = useCopy();

  const summary = block.summary ? (privacy ? redactLocalPaths(block.summary) : block.summary) : '';
  const timeText = fmtBlockTime(block.at);

  return (
    <div className="sv-compact" data-testid="sv-compact-divider">
      <div className="sv-compact-row">
        <span className="sv-compact-line" aria-hidden="true" />
        <button
          type="button"
          className="sv-compact-pill"
          aria-expanded={summary ? expanded : undefined}
          disabled={!summary}
          onClick={() => summary && setExpanded((v) => !v)}
          title={summary ? (expanded ? '收起压缩摘要' : '点击展开查看压缩摘要') : '上下文已压缩'}
        >
          <span className="sv-compact-label">上下文已压缩</span>
          {timeText && <span className="sv-compact-time">{timeText}</span>}
          {summary && (
            <svg className={`sv-chev ${expanded ? 'on' : ''}`} viewBox="0 0 16 16" aria-hidden="true">
              <path d="M4 6l4 4 4-4" />
            </svg>
          )}
        </button>
        <span className="sv-compact-line" aria-hidden="true" />
      </div>
      {expanded && summary && (
        <div className="sv-compact-body" data-testid="sv-compact-body">
          <div className="sv-compact-body-head">
            <span>压缩摘要内容</span>
            <button
              type="button"
              className="sv-compact-copy"
              onClick={() => copy(summary)}
            >
              {copied ? '已复制' : '复制'}
            </button>
          </div>
          <pre className="sv-compact-pre" data-private="">{summary}</pre>
        </div>
      )}
    </div>
  );
});
