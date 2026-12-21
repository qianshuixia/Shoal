import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import type {
  Card,
  CliToolInfo,
  Project,
  SessionActivity,
  SessionInfo,
  Task,
  TaskSearchIndexState,
  TaskSearchServerHit,
  TaskSearchServerResponse,
} from '../../shared/protocol.ts';
import {
  agentLabel,
  DELEGATION_LABEL,
  DELEGATION_MODE_SHORT,
  delegationState,
  quotaVendorOf,
  resolveCopyableSessionId,
  shortSessionId,
} from '../../shared/protocol.ts';
import {
  hasSearchableFreeText,
  MATCH_SOURCE_LABEL,
  searchTasks,
  splitHighlightSegments,
  TASK_SEARCH_QUERY_MAX,
  type TaskSearchKind,
  type TaskSearchScope,
  type TaskSearchSort,
  type TextRange,
} from '../../shared/taskSearch.ts';
import { AgentIcon } from './agentIcons.tsx';
import { CheckIcon, CopyIdIcon } from './bits.tsx';
import { copyText, isMacClient } from './ContextMenu.tsx';
import { projectPrivacyAttr, shouldMaskProject, usePrivacyState } from './privacy.ts';
import {
  fmtCompactDateTime,
  fmtFullDateTime,
  formatSessionIdCopyNotice,
  sessionIdTooltip,
  STATUS_LABEL,
} from './util.ts';

const MAX_RESULTS = 80;
const SERVER_SEARCH_DEBOUNCE_MS = 140;
const INDEX_REFRESH_POLL_MS = 2500;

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

// Alt+K palette: instant multi-field / fuzzy / multi-term search + persistent SQLite FTS5 transcript search,
// project/agent/kind filters, relevance/recent sort, and per-session ID copy.
export function TaskSearch({
  tasks,
  projects,
  sessionsById,
  cards,
  activityById,
  cliTools,
  onPick,
  onNotify,
  onClose,
}: {
  tasks: Task[];
  projects: Project[];
  sessionsById: Map<string, SessionInfo>;
  cards?: Card[];
  activityById?: Record<string, SessionActivity>;
  cliTools?: CliToolInfo[];
  onPick(task: Task): void;
  onNotify?(message: string): void;
  onClose(): void;
}) {
  const privacy = usePrivacyState();
  const isMac = useMemo(() => isMacClient(), []);
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const [scope, setScope] = useState<TaskSearchScope>('all');
  const [projectId, setProjectId] = useState('');
  const [agentFilter, setAgentFilter] = useState('');
  const [kindFilter, setKindFilter] = useState<TaskSearchKind>('all');
  const [sortMode, setSortMode] = useState<TaskSearchSort>('relevance');
  const [sel, setSel] = useState(0);
  const [copiedTaskId, setCopiedTaskId] = useState<string | null>(null);
  const [copyToast, setCopyToast] = useState('');
  const [serverPollTick, setServerPollTick] = useState(0);
  const [serverState, setServerState] = useState<{
    key: string;
    hits: Map<string, TaskSearchServerHit>;
    truncated: boolean;
    indexState?: TaskSearchIndexState;
  }>(() => ({ key: '', hits: new Map(), truncated: false }));
  const [searchingServer, setSearchingServer] = useState(false);

  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedAtRef = useRef(Date.now());

  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
  }, []);

  const availableAgents = useMemo(() => {
    const set = new Set<string>();
    for (const t of tasks) {
      if (t.roomId) continue;
      const s = t.sessionId ? sessionsById.get(t.sessionId) : undefined;
      const a = s?.agent ?? t.agent;
      if (a) set.add(a);
    }
    return [...set].sort((a, b) => agentLabel(a, cliTools).localeCompare(agentLabel(b, cliTools)));
  }, [tasks, sessionsById, cliTools]);

  const trimmed = deferredQuery.trim().slice(0, TASK_SEARCH_QUERY_MAX);
  const shouldServerSearch = useMemo(() => hasSearchableFreeText(trimmed), [trimmed]);
  const serverKey = `${trimmed}\0${scope}\0${projectId}\0${agentFilter}\0${kindFilter}`;

  useEffect(() => {
    if (!shouldServerSearch) {
      setServerState({ key: '', hits: new Map(), truncated: false });
      setSearchingServer(false);
      return;
    }
    const ac = new AbortController();
    setSearchingServer(true);
    const timer = setTimeout(async () => {
      try {
        const sp = new URLSearchParams({ q: trimmed, scope });
        if (projectId) sp.set('projectId', projectId);
        if (agentFilter) sp.set('agent', agentFilter);
        if (kindFilter !== 'all') sp.set('kind', kindFilter);
        const res = await fetch(`/api/tasks/search?${sp.toString()}`, { signal: ac.signal });
        if (!res.ok) throw new Error();
        const data = (await res.json()) as TaskSearchServerResponse;
        if (ac.signal.aborted) return;
        const map = new Map<string, TaskSearchServerHit>();
        for (const h of data.hits) map.set(h.taskId, h);
        setServerState({
          key: serverKey,
          hits: map,
          truncated: Boolean(data.truncated),
          indexState: data.indexState,
        });
      } catch {
        if (!ac.signal.aborted) {
          setServerState({ key: serverKey, hits: new Map(), truncated: false });
        }
      } finally {
        if (!ac.signal.aborted) setSearchingServer(false);
      }
    }, SERVER_SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      ac.abort();
    };
  }, [trimmed, scope, projectId, agentFilter, kindFilter, serverKey, shouldServerSearch, serverPollTick]);

  const isIndexingNow = Boolean(
    shouldServerSearch &&
    serverState.key === serverKey &&
    serverState.indexState?.indexing &&
    serverState.indexState.total > 0 &&
    serverState.indexState.indexed < serverState.indexState.total,
  );

  useEffect(() => {
    if (!isIndexingNow) return;
    const t = setTimeout(() => setServerPollTick((n) => n + 1), INDEX_REFRESH_POLL_MS);
    return () => clearTimeout(t);
  }, [isIndexingNow, serverPollTick]);

  const activeServerHits = useMemo(() => {
    if (!shouldServerSearch || serverState.key !== serverKey) return undefined;
    return serverState.hits.size > 0 ? serverState.hits : undefined;
  }, [shouldServerSearch, serverState, serverKey]);

  const serverTruncated =
    shouldServerSearch && serverState.key === serverKey && serverState.truncated;

  const { results, totalScoped, counts } = useMemo(
    () =>
      searchTasks({
        tasks,
        projects,
        sessionsById,
        cards,
        activityById,
        cliTools,
        query: deferredQuery,
        scope,
        projectId: projectId || undefined,
        agent: agentFilter || undefined,
        kind: kindFilter,
        sort: sortMode,
        serverHits: activeServerHits,
        limit: MAX_RESULTS,
      }),
    [
      tasks,
      projects,
      sessionsById,
      cards,
      activityById,
      cliTools,
      deferredQuery,
      scope,
      projectId,
      agentFilter,
      kindFilter,
      sortMode,
      activeServerHits,
    ],
  );

  useEffect(() => {
    setSel((i) => (results.length ? Math.min(i, results.length - 1) : 0));
  }, [results.length]);

  useEffect(() => {
    listRef.current?.querySelector('.search-item.on')?.scrollIntoView({ block: 'nearest' });
  }, [sel, results]);

  const handleCopySessionId = useCallback(async (task: Task, session?: SessionInfo) => {
    const resolved = resolveCopyableSessionId(session, task.sessionId);
    if (!resolved) return;
    const ok = await copyText(resolved.id);
    const msg = formatSessionIdCopyNotice(resolved, ok, privacy.full);
    onNotify?.(msg);
    if (ok) {
      setCopiedTaskId(task.id);
      setCopyToast(msg);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        setCopiedTaskId(null);
        setCopyToast('');
      }, 1800);
    } else {
      setCopyToast(msg);
    }
  }, [onNotify, privacy.full]);

  const move = (dir: number) => setSel((i) => (results.length ? (i + dir + results.length) % results.length : 0));
  const hasFilters = Boolean(projectId || agentFilter || kindFilter !== 'all');
  const selectedItem = results[sel];
  const selectedCopyable = selectedItem
    ? resolveCopyableSessionId(selectedItem.session, selectedItem.task.sessionId)
    : null;

  const countText = totalScoped > results.length
    ? `前 ${results.length} / 共 ${totalScoped} 条`
    : `${totalScoped} 条结果`;

  const metaStatus = searchingServer
    ? '正在检索对话…'
    : isIndexingNow && serverState.indexState
      ? `${countText} · 索引构建中 ${serverState.indexState.indexed}/${serverState.indexState.total}`
      : serverTruncated
        ? `${countText}（部分对话未扫描）`
        : countText;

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
            placeholder="搜索标题、项目、需求、对话记录或会话 ID（支持 project: / agent: / 空格多词）"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSel(0);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'c') {
                const hit = results[sel];
                if (hit) {
                  e.preventDefault();
                  void handleCopySessionId(hit.task, hit.session);
                }
                return;
              }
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
          <span className={`search-meta ${searchingServer || isIndexingNow ? 'is-busy' : ''}`} data-testid="task-search-meta">
            {metaStatus}
          </span>
        </div>

        <div className="search-filters" aria-label="筛选与排序">
          {projects.length > 1 && (
            <select
              className={`search-filter-select ${projectId ? 'on' : ''}`}
              data-testid="task-search-project-filter"
              data-private={projectId ? projectPrivacyAttr(projects.find((p) => p.id === projectId)) : undefined}
              aria-label="按项目筛选"
              value={projectId}
              onChange={(e) => {
                setProjectId(e.target.value);
                setSel(0);
                inputRef.current?.focus();
              }}
            >
              <option value="">所有项目</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
          )}
          {availableAgents.length > 1 && (
            <select
              className={`search-filter-select ${agentFilter ? 'on' : ''}`}
              data-testid="task-search-agent-filter"
              aria-label="按工具筛选"
              value={agentFilter}
              onChange={(e) => {
                setAgentFilter(e.target.value);
                setSel(0);
                inputRef.current?.focus();
              }}
            >
              <option value="">所有工具</option>
              {availableAgents.map((a) => (
                <option key={a} value={a}>{agentLabel(a, cliTools)}</option>
              ))}
            </select>
          )}
          <select
            className={`search-filter-select ${kindFilter !== 'all' ? 'on' : ''}`}
            data-testid="task-search-kind-filter"
            aria-label="按任务类型筛选"
            value={kindFilter}
            onChange={(e) => {
              setKindFilter(e.target.value as TaskSearchKind);
              setSel(0);
              inputRef.current?.focus();
            }}
          >
            <option value="all">主 / 子任务</option>
            <option value="main">仅主任务</option>
            <option value="delegated">仅委派子任务</option>
          </select>
          <button
            type="button"
            className={`search-sort-btn ${sortMode === 'recent' ? 'on' : ''}`}
            data-testid="task-search-sort-toggle"
            title={sortMode === 'relevance' ? '当前按相关度排序，点击切换为最近活跃优先' : '当前按最近活跃排序，点击切换为相关度优先'}
            onClick={() => {
              setSortMode((m) => (m === 'relevance' ? 'recent' : 'relevance'));
              setSel(0);
              inputRef.current?.focus();
            }}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M5 3v10M5 13l-2-2M5 13l2-2M11 13V3M11 3L9 5M11 3l2 2" />
            </svg>
            <span>{sortMode === 'relevance' ? '相关度' : '最近活跃'}</span>
          </button>
          {hasFilters && (
            <button
              type="button"
              className="search-filter-reset"
              data-testid="task-search-filter-reset"
              onClick={() => {
                setProjectId('');
                setAgentFilter('');
                setKindFilter('all');
                setSel(0);
                inputRef.current?.focus();
              }}
            >
              重置筛选
            </button>
          )}
        </div>

        <div className="search-list" ref={listRef} role="listbox">
          {results.map((r, i) => {
            const { task: t, session: s, project, parentTask, displayTitle } = r;
            const st = searchStateMeta(t, s);
            const delegMode = t.delegation?.mode;
            const showSubLine = Boolean(r.snippet || parentTask);
            const copyable = resolveCopyableSessionId(s, t.sessionId);
            const isCopied = copiedTaskId === t.id;
            const timeLabel = fmtCompactDateTime(r.recency, mountedAtRef.current);
            const timeFull = fmtFullDateTime(r.recency);
            return (
              <div
                key={t.id}
                role="option"
                aria-selected={i === sel}
                className={`search-item ${showSubLine ? 'has-sub' : ''} ${i === sel ? 'on' : ''}`}
                data-testid="task-search-item"
                data-task-id={t.id}
                data-session-id={s?.id ?? ''}
                data-native-session-id={s?.nativeSessionId ?? ''}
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
                  <span className="search-title" data-private="" title={privacy.full ? undefined : displayTitle}>
                    <HighlightedText text={displayTitle} ranges={r.titleRanges} />
                  </span>
                  {project?.name && (
                    <span
                      className="search-project"
                      data-private={projectPrivacyAttr(project)}
                      title={shouldMaskProject(privacy, project) ? undefined : project.name}
                    >
                      <HighlightedText text={project.name} ranges={r.projectRanges} />
                    </span>
                  )}
                  {timeLabel && (
                    <span className="search-time" title={timeFull}>{timeLabel}</span>
                  )}
                  <span className={`search-state ${st.tone}`}>{st.label}</span>
                  {copyable && (
                    <button
                      type="button"
                      className={`search-copy-id ${isCopied ? 'is-copied' : ''}`}
                      data-testid="task-search-copy-id"
                      data-session-id-value={copyable.id}
                      data-session-id-kind={copyable.kind}
                      aria-label={isCopied ? '已复制会话 ID' : '复制会话 ID'}
                      title={sessionIdTooltip(copyable, privacy.full)}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleCopySessionId(t, s);
                        inputRef.current?.focus();
                      }}
                    >
                      {isCopied ? <CheckIcon /> : <CopyIdIcon />}
                    </button>
                  )}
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
              ) : hasFilters ? (
                <>
                  当前筛选条件下没有匹配的任务（
                  <button
                    type="button"
                    className="link"
                    onClick={() => {
                      setProjectId('');
                      setAgentFilter('');
                      setKindFilter('all');
                    }}
                  >
                    清除筛选
                  </button>
                  ）
                </>
              ) : (
                '没有匹配的任务'
              )}
            </div>
          )}
        </div>

        <div className="search-footer">
          <div className="search-hints">
            <span><kbd>↑</kbd><kbd>↓</kbd> 切换</span>
            <span><kbd>Enter</kbd> 打开</span>
            <span><kbd>{isMac ? '⌘⇧C' : 'Ctrl+Shift+C'}</kbd> 复制会话 ID</span>
            <span><kbd>Esc</kbd> 关闭</span>
          </div>
          <div className={`search-footer-status ${copyToast ? 'is-copied' : ''}`} data-testid="task-search-footer-status">
            {copyToast ? (
              copyToast
            ) : selectedCopyable ? (
              privacy.full ? (
                <span>{selectedCopyable.kind === 'native' ? '已选中会话 ID' : '已选中 Shoal ID'}</span>
              ) : (
                <span data-private="" title={selectedCopyable.id}>
                  {selectedCopyable.kind === 'native' ? '会话 ID' : 'Shoal ID'}：{shortSessionId(selectedCopyable.id)}
                </span>
              )
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
