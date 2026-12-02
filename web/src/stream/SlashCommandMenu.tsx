import { useEffect, useRef } from 'react';
import type { SlashCommandItem } from '../../../shared/protocol.ts';

const SOURCE_LABEL: Record<SlashCommandItem['source'], string | null> = {
  builtin: null,
  project: '项目',
  user: '自定义',
};

export function SlashCommandMenu({
  agentLabel,
  items,
  activeIndex,
  loading,
  onHover,
  onSelect,
}: {
  agentLabel: string;
  items: readonly SlashCommandItem[];
  activeIndex: number;
  loading?: boolean;
  onHover: (index: number) => void;
  onSelect: (item: SlashCommandItem) => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-slash-idx="${activeIndex}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, items.length]);

  return (
    <div
      className="sv-slash-menu"
      role="listbox"
      aria-label="斜杠命令列表"
      data-testid="sv-slash-menu"
      onMouseDown={(e) => e.preventDefault()}
    >
      <div className="sv-slash-head">
        <span className="sv-slash-title">
          {agentLabel ? `${agentLabel} 斜杠命令` : '斜杠命令'}
        </span>
        <span className="sv-slash-keys">↑↓ 选择 · Tab 补全 · Enter 执行 · Esc 关闭</span>
      </div>
      <div className="sv-slash-list" ref={listRef}>
        {items.length === 0 ? (
          <div className="sv-slash-empty" data-testid="sv-slash-empty">
            {loading ? '正在读取当前 CLI 命令…' : '未匹配到内置或自定义命令，按 Enter 可直接发送到终端'}
          </div>
        ) : (
          items.map((item, idx) => {
            const active = idx === activeIndex;
            const srcLabel = SOURCE_LABEL[item.source];
            return (
              <button
                key={`${item.source}-${item.name}`}
                type="button"
                role="option"
                aria-selected={active}
                data-slash-idx={idx}
                data-testid={`sv-slash-item-${item.name}`}
                className={`sv-slash-item ${active ? 'is-active' : ''}`}
                onMouseEnter={() => onHover(idx)}
                onClick={() => onSelect(item)}
              >
                <span className="sv-slash-main">
                  <span className="sv-slash-name">/{item.name}</span>
                  {item.argHint && <span className="sv-slash-arg">{item.argHint}</span>}
                </span>
                <span className="sv-slash-desc">{item.description}</span>
                <span className="sv-slash-badges">
                  {srcLabel && <span className={`sv-slash-badge is-${item.source}`}>{srcLabel}</span>}
                  {item.behavior === 'terminal' && <span className="sv-slash-badge is-terminal">终端</span>}
                </span>
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}
