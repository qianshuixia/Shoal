import { useEffect, useRef } from 'react';
import type { SlashCommandItem } from '../../../shared/protocol.ts';
import { formatCommandToken, SLASH_MENU_TABS, type SlashMenuTab } from './slashCommands.ts';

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
  activeTab = 'all',
  availableTabs,
  recentNames,
  onTabChange,
  onHover,
  onSelect,
}: {
  agentLabel: string;
  items: readonly SlashCommandItem[];
  activeIndex: number;
  loading?: boolean;
  activeTab?: SlashMenuTab;
  availableTabs?: readonly SlashMenuTab[];
  recentNames?: readonly string[];
  onTabChange?: (tab: SlashMenuTab) => void;
  onHover: (index: number) => void;
  onSelect: (item: SlashCommandItem) => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const recentSet = new Set((recentNames ?? []).map((n) => n.toLowerCase()));
  const tabsToShow = SLASH_MENU_TABS.filter((t) => !availableTabs || availableTabs.includes(t.id));

  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-slash-idx="${activeIndex}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, items.length]);

  return (
    <div
      className="sv-slash-menu"
      role="listbox"
      aria-label="命令与技能列表"
      data-testid="sv-slash-menu"
      onMouseDown={(e) => e.preventDefault()}
    >
      <div className="sv-slash-head">
        <span className="sv-slash-title">
          {agentLabel ? `${agentLabel} 命令与技能` : '命令与技能'}
        </span>
        <span className="sv-slash-keys">↑↓ 选择 · Tab 补全 · Enter 填入/执行 · Esc 关闭</span>
      </div>
      {onTabChange && tabsToShow.length > 1 && (
        <div className="sv-slash-tabs" role="tablist" aria-label="技能与命令分类" data-testid="sv-slash-tabs">
          {tabsToShow.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={activeTab === tab.id}
              data-testid={`sv-slash-tab-${tab.id}`}
              className={`sv-slash-tab ${activeTab === tab.id ? 'is-active' : ''}`}
              onClick={() => onTabChange(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>
      )}
      <div className="sv-slash-list" ref={listRef}>
        {items.length === 0 ? (
          <div className="sv-slash-empty" data-testid="sv-slash-empty">
            {loading ? '正在读取当前 CLI 命令与技能…' : '未匹配到内置命令或技能，按 Enter 可直接发送到终端'}
          </div>
        ) : (
          items.map((item, idx) => {
            const active = idx === activeIndex;
            const srcLabel = SOURCE_LABEL[item.source];
            const isRecent = item.isSkill && recentSet.has(item.name.toLowerCase());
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
                  <span className="sv-slash-name">{formatCommandToken(item)}</span>
                  {item.argHint && <span className="sv-slash-arg">{item.argHint}</span>}
                </span>
                <span className="sv-slash-desc">{item.description}</span>
                <span className="sv-slash-badges">
                  {isRecent && <span className="sv-slash-badge is-recent">最近</span>}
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
