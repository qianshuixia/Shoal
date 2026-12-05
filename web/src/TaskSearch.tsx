import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  Card,
  CliToolInfo,
  Project,
  SessionActivity,
  SessionInfo,
  Task,
  TaskSearchServerHit,
  TaskSearchServerResponse,
} from '../../shared/protocol.ts';
import {
  DELEGATION_LABEL,
  DELEGATION_MODE_SHORT,
  delegationState,
  quotaVendorOf,
} from '../../shared/protocol.ts';
import {
  MATCH_SOURCE_LABEL,
  searchTasks,
  splitHighlightSegments,
  TASK_SEARCH_QUERY_MAX,
  type TaskSearchScope,
  type TextRange,
} from '../../shared/taskSearch.ts';
import { AgentIcon } from './agentIcons.tsx';
import { STATUS_LABEL } from './util.ts';

const MAX_RESULTS = 80;
const SERVER_SEARCH_DEBOUNCE_MS = 160;
const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;

function HighlightedText({ text, ranges }: { text: string; ranges?: readonly TextRange[] }) {
  const segs = splitHighlightSegments(text, ranges);
  return (
    <>
      {segs.map((seg, idx) =>
        seg.hit ? (
          <mark key={idx} className="search-hl">{seg.text}</mark>
        ) : (
          <span key={idx}>{seg.text}</span>
        ),
      )}
    </>
  );
}

function searchStateMeta(t: Task, s?: SessionInfo): { label: string; tone: string } {
  const delegSt = delegationState(t, s);
  if (delegSt) {
    const modePrefix = t.delegation?.mode ? `${DELEGATION_MODE_SHORT[t.delegation.mode]} · ` : '';
    const tone =
      delegSt === 'needs_you' ? 'is-warn'
        : delegSt === 'working' || delegSt === 'rework' ? 'is-work'
          : delegSt === 'review' ? 'is-review'
            : delegSt === 'accepted' ? 'is-ok'
              : 'is-muted';
    return { label: `${modePrefix}${DELEGATION_LABEL[delegSt]}`, tone };
  }
  if (t.phase === 'archived') return { label: '已归档', tone: 'is-muted' };
  if (!s || s.status === 'exited') {
    if (t.phase === 'review') return { label: '待验收', tone: 'is-review' };
    return { label: '已退出', tone: 'is-muted' };
  }
  if (s.blocked || s.limit || s.status === 'needs_you') return { label: s.limit ? '额度用完' : '需要你', tone: 'is-warn' };
  if (s.status === 'working' || s.status === 'starting') return { label: STATUS_LABEL[s.status], tone: 'is-work' };
  if (t.phase === 'review') return { label: '待验收', tone: 'is-review' };
  if (t.phase === 'approved') return { label: '已通过', tone: 'is-ok' };
  return { label: STATUS_LABEL[s.status], tone: 'is-live' };
}

// Alt+K palette: instant multi-field / fuzzy / multi-term search + async transcript search, ↑/↓ to move, Enter to open, Esc to close.
export function TaskSearch({
  tasks,
  projects,
  sessionsById,
  cards,
  activityById,
  cliTools,
  onPick,
  onClose,
}: {
  tasks: Task[];
  projects: Project[];
  sessionsById: Map<string, SessionInfo>;
  cards?: Card[];
  activityById?: Record<string, SessionActivity>;
  cliTools?: CliToolInfo[];
  onPick(task: Task): void;
  onClose(): void;
}) {
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState<TaskSearchScope>('all');
  const [sel, setSel] = useState(0);
  const [serverState, setServerState] = useState<{
    query: string;
    hitsByScope: Partial<Record<TaskSearchScope, Map<string, TaskSearchServerHit>>>;
    truncatedByScope: Partial<Record<TaskSearchScope, boolean>>;
  }>(() => ({ query: '', hitsByScope: {}, truncatedByScope: {} }));
  const [searchingServer, setSearchingServer] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const trimmed = query.trim().slice(0, TASK_SEARCH_QUERY_MAX);
  const shouldServerSearch = trimmed.length >= 2 || (trimmed.length >= 1 && CJK_RE.test(trimmed));

  useEffect(() => {
    if (!shouldServerSearch) {
      setServerState({ query: '', hitsByScope: {}, truncatedByScope: {} });
      setSearchingServer(false);
      return;
    }
    const ac = new AbortController();
    setSearchingServer(true);
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(
          `/api/tasks/search?q=${encodeURIComponent(trimmed)}&scope=${encodeURIComponent(scope)}`,
          { signal: ac.signal },
        );
        if (!res.ok) throw new Error();
        const data = (await res.json()) as TaskSearchServerResponse;
        if (ac.signal.aborted) return;
        const map = new Map<string, TaskSearchServerHit>();
        for (const h of data.hits) map.set(h.taskId, h);
        setServerState((prev) =>
          prev.query === trimmed
            ? {
                query: trimmed,
                hitsByScope: { ...prev.hitsByScope, [scope]: map },
                truncatedByScope: { ...prev.truncatedByScope, [scope]: Boolean(data.truncated) },
              }
            : {
                query: trimmed,
                hitsByScope: { [scope]: map },
                truncatedByScope: { [scope]: Boolean(data.truncated) },
              },
        );
      } catch {
        if (!ac.signal.aborted) {
          setServerState((prev) =>
            prev.query === trimmed
              ? {
                  query: trimmed,
                  hitsByScope: { ...prev.hitsByScope, [scope]: new Map() },
                  truncatedByScope: { ...prev.truncatedByScope, [scope]: false },
                }
              : { query: trimmed, hitsByScope: {}, truncatedByScope: {} },
          );
        }
      } finally {
        if (!ac.signal.aborted) setSearchingServer(false);
      }
    }, SERVER_SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      ac.abort();
    };
  }, [trimmed, scope, shouldServerSearch]);

  const activeServerHits = useMemo(() => {
    if (!shouldServerSearch || serverState.query !== trimmed) return undefined;
    const merged = new Map<string, TaskSearchServerHit>();
    for (const map of Object.values(serverState.hitsByScope)) {
      if (!map) continue;
      for (const [id, hit] of map) merged.set(id, hit);
    }
    return merged.size > 0 ? merged : undefined;
  }, [shouldServerSearch, serverState, trimmed]);

  const serverTruncated =
    shouldServerSearch && serverState.query === trimmed && Boolean(serverState.truncatedByScope[scope]);

  const { results, counts } = useMemo(
    () =>
      searchTasks({
        tasks,
        projects,
        sessionsById,
        cards,
        activityById,
        cliTools,
        query,
        scope,
        serverHits: activeServerHits,
        limit: MAX_RESULTS,
      }),
    [tasks, projects, sessionsById, cards, activityById, cliTools, query, scope, activeServerHits],
  );

  useEffect(() => {
    setSel((i) => (results.length ? Math.min(i, results.length - 1) : 0));
  }, [results.length]);

  useEffect(() => {
    listRef.current?.querySelector('.search-item.on')?.scrollIntoView({ block: 'nearest' });
  }, [sel, results]);

  const move = (dir: number) => setSel((i) => (results.length ? (i + dir + results.length) % results.length : 0));

  return (
    <div className="overlay search-overlay" data-testid="task-search" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal search-modal" role="dialog" aria-label="搜索任务">
        <div className="search-input-wrap">
          <svg className="search-ico" viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="7" cy="7" r="4.25" />
            <path d="M10.25 10.25L13.5 13.5" />
          </svg>
          <input
            ref={inputRef}
            autoFocus
            data-testid="task-search-input"
            data-private=""
            placeholder="搜索标题、项目、需求内容、对话记录或子任务（支持空格多词）"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSel(0);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'ArrowDown') { e.preventDefault(); move(1); }
              else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
              else if (e.key === 'Enter') {
                e.preventDefault();
                const hit = results[sel];
                if (hit) onPick(hit.task);
              } else if (e.key === 'Escape') {
                e.preventDefault();
                onClose();
              }
            }}
          />
          {query && (
            <button
              type="button"
              className="search-clear"
              data-testid="task-search-clear"
              aria-label="清空搜索"
              onClick={() => {
                setQuery('');
                setSel(0);
                inputRef.current?.focus();
              }}
            >
              ×
            </button>
          )}
        </div>

        <div className="search-toolbar">
          <div className="search-scopes" role="tablist" aria-label="搜索范围">
            {([
              ['all', '全部', counts.all],
              ['active', '活跃', counts.active],
              ['archived', '已归档', counts.archived],
            ] as const).map(([key, label, count]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={scope === key}
                className={`search-scope-btn ${scope === key ? 'on' : ''}`}
                data-testid={`task-search-scope-${key}`}
                onClick={() => {
                  setScope(key);
                  setSel(0);
                  inputRef.current?.focus();
                }}
              >
                <span>{label}</span>
                <span className="search-scope-count">{count}</span>
              </button>
            ))}
          </div>
          <span className="search-meta">
            {searchingServer
              ? '正在检索对话记录…'
              : serverTruncated
                ? `${results.length} 条结果（部分对话未扫描）`
                : `${results.length} 条结果`}
          </span>
        </div>

        <div className="search-list" ref={listRef} role="listbox">
          {results.map((r, i) => {
            const { task: t, session: s, project, parentTask, displayTitle } = r;
            const st = searchStateMeta(t, s);
            const delegMode = t.delegation?.mode;
            const showSubLine = Boolean(r.snippet || parentTask);
            return (
              <div
                key={t.id}
                role="option"
                aria-selected={i === sel}
                className={`search-item ${showSubLine ? 'has-sub' : ''} ${i === sel ? 'on' : ''}`}
                data-testid="task-search-item"
                data-task-id={t.id}
                data-session-id={s?.id ?? ''}
                onMouseMove={() => i !== sel && setSel(i)}
                onClick={() => onPick(t)}
              >
                <div className="search-item-main">
                  <span className="search-dot" style={{ background: t.color }} />
                  <span className="agent-mark">
                    <AgentIcon agent={s?.agent ?? t.agent} fallbackAgent={quotaVendorOf(s?.agent ?? t.agent, cliTools)} />
                  </span>
                  {t.delegation && (
                    <span className={`search-kind-badge ${delegMode ? `is-${delegMode}` : ''}`}>
                      {delegMode ? DELEGATION_MODE_SHORT[delegMode] : '子'}
                    </span>
                  )}
                  <span className="search-title" data-private="">
                    <HighlightedText text={displayTitle} ranges={r.titleRanges} />
                  </span>
                  {project?.name && (
                    <span className="search-project" data-private="">
                      <HighlightedText text={project.name} ranges={r.projectRanges} />
                    </span>
                  )}
                  <span className={`search-state ${st.tone}`}>{st.label}</span>
                </div>
                {showSubLine && (
                  <div className="search-item-sub">
                    {r.snippet && r.matchSource ? (
                      <>
                        <span className="search-src-tag">{MATCH_SOURCE_LABEL[r.matchSource]}</span>
                        <span className="search-snippet" data-private="">
                          <HighlightedText text={r.snippet} ranges={r.snippetRanges} />
                        </span>
                      </>
                    ) : parentTask ? (
                      <span className="search-parent-hint" data-private="">↳ 所属主任务：{parentTask.title}</span>
                    ) : null}
                  </div>
                )}
              </div>
            );
          })}
          {!results.length && (
            <div className="search-empty">
              {searchingServer ? '正在检索历史对话记录…' : scope !== 'all' && counts.all > 0 ? (
                <>
                  当前范围没有匹配项（其他范围共有 {counts.all} 条，
                  <button type="button" className="link" onClick={() => setScope('all')}>切换全部</button>）
                </>
              ) : (
                '没有匹配的任务'
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
