import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { projectPrivacyAttr, shouldMaskProject, usePrivacyState } from './privacy.ts';
import type {
  AgentKind,
  CliToolInfo,
  Project,
  QuotaInfo,
  UsageCounts,
  UsageDailyPoint,
  UsageDayResponse,
  UsageFilterOption,
  UsageHeatmapDay,
  UsageHeatmapResponse,
  UsageReport,
  UsageRow,
  UsageScope,
} from '../../shared/protocol.ts';
import { agentLabel, quotaKeyOf, usageTotal } from '../../shared/protocol.ts';
import { formatUsd, PRICING_TABLE_VERSION } from '../../shared/pricing.ts';
import { AgentIcon } from './agentIcons.tsx';
import { QuotaDashboard } from './QuotaPanel.tsx';
import { liveWindows, quotaDisplayAgents, type QuotaDisplayMode } from './quota.ts';
import { TaskUsageDetail } from './TaskUsageDetail.tsx';
import { UsageAuditPanel } from './UsageAuditPanel.tsx';
import { fmtPct, fmtTokens, hitRate } from './util.ts';

type Preset = 'all' | 'today' | 'yesterday' | '7d' | '30d' | '1y' | 'custom';
type Group = 'byTask' | 'byModel' | 'byVendor' | 'byAgent' | 'byProject' | 'byAccount';
type RankDim = 'byAgent' | 'byModel' | 'byProject' | 'byTask' | 'byAccount';
type TrendMetric = 'tokens' | 'cost' | 'sessions';
type StatsSection = 'all' | 'limits' | 'audit';

const PRESETS: [Preset, string, string?][] = [
  ['all', '概览', '1'],
  ['today', '今天', '2'],
  ['yesterday', '昨天', '3'],
  ['7d', '近 7 天', '4'],
  ['30d', '近 30 天', '5'],
  ['1y', '近 1 年', '6'],
  ['custom', '自定义'],
];

const GROUPS: [Group, string][] = [
  ['byTask', '任务'],
  ['byModel', '模型'],
  ['byVendor', '厂商'],
  ['byAgent', 'CLI'],
  ['byProject', '项目'],
  ['byAccount', '账号'],
];

const RANK_DIMS: [RankDim, string][] = [
  ['byAgent', 'Agent'],
  ['byModel', '模型'],
  ['byProject', '项目'],
  ['byTask', '任务'],
  ['byAccount', '账号'],
];

const REFRESH_MS = 10_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

type NumericCountKey = 'input' | 'output' | 'cacheRead' | 'cacheWrite' | 'reasoning' | 'requests' | 'unallocated';
const countVal = (c: UsageCounts, k: NumericCountKey): number => c[k] ?? 0;

// Stack order bottom -> top; colors are validated on --surface with added neutral gray for coarse unallocated backfill.
const SERIES: { key: NumericCountKey; label: string; color: string }[] = [
  { key: 'cacheRead', label: '缓存读取', color: '#3987e5' },
  { key: 'cacheWrite', label: '缓存写入', color: '#d95926' },
  { key: 'input', label: '输入', color: '#199e70' },
  { key: 'output', label: '输出', color: '#c98500' },
  { key: 'unallocated', label: '早期聚合', color: '#64748b' },
];

const midnight = (t: number) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
const localFloorHour = (t: number) => { const d = new Date(t); d.setMinutes(0, 0, 0); return d.getTime(); };
const addDays = (t: number, n: number) => { const d = new Date(t); d.setDate(d.getDate() + n); return d.getTime(); };
const dateInput = (t: number) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const parseDate = (s: string) => { const [y, m, d] = s.split('-').map(Number); return y ? new Date(y, m - 1, d).getTime() : NaN; };

function detectClientTz(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function rangeOf(p: Preset, start: string, end: string, now: number): { from: number | null; to: number | null } {
  const today = midnight(now);
  if (p === 'today') return { from: today, to: null };
  if (p === 'yesterday') return { from: addDays(today, -1), to: today };
  if (p === '7d') return { from: addDays(today, -6), to: null };
  if (p === '30d') return { from: addDays(today, -29), to: null };
  if (p === '1y') return { from: addDays(today, -364), to: null };
  if (p === 'custom') {
    const a = parseDate(start);
    const b = parseDate(end);
    return { from: Number.isFinite(a) ? a : null, to: Number.isFinite(b) ? addDays(b, 1) : null };
  }
  return { from: null, to: null };
}

export const fmt = fmtTokens;
const full = (n: number) => Math.round(n).toLocaleString('en-US');
const pct = fmtPct;
const clock = (t: number) => new Date(t).toLocaleTimeString('zh-CN', { hour12: false });
const shortDay = (t: number) => { const d = new Date(t); return `${d.getMonth() + 1}/${d.getDate()}`; };
const shortDayStr = (iso: string) => {
  const [, m, d] = iso.split('-');
  return m && d ? `${Number(m)}/${Number(d)}` : iso;
};

export function StatsView({
  visible, projects = [], quota, agents, cliTools, now, quotaMode, refreshingQuota, focusTask, onQuotaModeChange, onRefreshQuota, onOpenSession, onRelayTask, onNotice,
}: {
  visible: boolean;
  projects?: Project[];
  quota: Partial<Record<AgentKind, QuotaInfo>>;
  agents: AgentKind[];
  cliTools?: CliToolInfo[];
  now: number;
  quotaMode: QuotaDisplayMode;
  refreshingQuota: boolean;
  focusTask?: { taskId: string; seq: number } | null;
  onQuotaModeChange(mode: QuotaDisplayMode): void;
  onRefreshQuota(): void;
  onOpenSession?(sessionId: string): void;
  onRelayTask?(taskId: string): Promise<void>;
  onNotice?(msg: string): void;
}) {
  const clientTz = useMemo(() => detectClientTz(), []);
  const statsRef = useRef<HTMLElement>(null);
  const provWrapRef = useRef<HTMLDivElement>(null);
  const lastDrillTriggerRef = useRef<HTMLElement | null>(null);
  const savedScrollTopRef = useRef<number>(0);

  const [section, setSection] = useState<StatsSection>('all');
  const [scope, setScope] = useState<UsageScope>('all');
  const [providerFilter, setProviderFilter] = useState<string>('all');
  const [preset, setPreset] = useState<Preset>('7d');
  const [start, setStart] = useState(() => dateInput(addDays(Date.now(), -6)));
  const [end, setEnd] = useState(() => dateInput(Date.now()));
  const [agentFilter, setAgentFilter] = useState<string>('');
  const [projectFilter, setProjectFilter] = useState<string>('');
  const [accountFilter, setAccountFilter] = useState<string>('');
  const [trendMetric, setTrendMetric] = useState<TrendMetric>('tokens');
  const [rankDim, setRankDim] = useState<RankDim>('byAgent');
  const [group, setGroup] = useState<Group>('byTask');
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [drillDay, setDrillDay] = useState<string | null>(null);
  const [provenanceOpen, setProvenanceOpen] = useState(false);
  const [rescanning, setRescanning] = useState(false);

  const [report, setReport] = useState<UsageReport | null>(null);
  const [reportKey, setReportKey] = useState('');
  const [heatmap, setHeatmap] = useState<UsageHeatmapResponse | null>(null);
  const [heatmapKey, setHeatmapKey] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);

  const reportQueryKey = `${scope}|${clientTz}|${preset}|${preset === 'custom' ? start : ''}|${preset === 'custom' ? end : ''}|${agentFilter}|${projectFilter}|${accountFilter}`;
  const heatmapQueryKey = `${scope}|${clientTz}|${agentFilter}|${projectFilter}|${accountFilter}`;

  // Click-outside close for ProvenancePopover
  useEffect(() => {
    if (!provenanceOpen) return;
    const onDown = (e: MouseEvent) => {
      if (provWrapRef.current && !provWrapRef.current.contains(e.target as Node)) {
        setProvenanceOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [provenanceOpen]);

  useEffect(() => {
    if (focusTask?.taskId) setSelectedTaskId(focusTask.taskId);
  }, [focusTask?.taskId, focusTask?.seq]);

  useEffect(() => {
    if (!visible || selectedTaskId) return;
    const t = setInterval(() => setTick((n) => n + 1), REFRESH_MS);
    return () => clearInterval(t);
  }, [visible, selectedTaskId]);

  // Fetch main UsageReport with AbortController
  useEffect(() => {
    if (!visible || selectedTaskId || section !== 'all') return;
    const ac = new AbortController();
    const { from, to } = rangeOf(preset, start, end, Date.now());
    const q = new URLSearchParams();
    q.set('scope', scope);
    q.set('tz', clientTz);
    if (from !== null) q.set('from', String(from));
    if (to !== null) q.set('to', String(to));
    if (agentFilter) q.set('agent', agentFilter);
    if (projectFilter) q.set('project', projectFilter);
    if (accountFilter) q.set('account', accountFilter);
    setLoading(true);
    fetch(`/api/usage?${q}`, { signal: ac.signal })
      .then(async (res) => {
        const body = await res.json();
        if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
        return body as UsageReport;
      })
      .then((r) => {
        if (!ac.signal.aborted) {
          setReport(r);
          setReportKey(reportQueryKey);
          setError('');
        }
      })
      .catch((e: Error) => {
        if (!ac.signal.aborted && e.name !== 'AbortError') {
          setError(`读取统计失败：${e.message}`);
        }
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false);
      });
    return () => ac.abort();
  }, [visible, section, scope, clientTz, preset, start, end, agentFilter, projectFilter, accountFilter, tick, selectedTaskId, reportQueryKey]);

  const showHeatmap = preset !== 'today' && preset !== 'yesterday';

  // Fetch Annual Heatmap (cached server-side by indexVersion + shoalGen)
  useEffect(() => {
    if (!visible || selectedTaskId || section !== 'all' || !showHeatmap) return;
    const ac = new AbortController();
    const q = new URLSearchParams();
    q.set('scope', scope);
    q.set('tz', clientTz);
    q.set('days', '365');
    if (agentFilter) q.set('agent', agentFilter);
    if (projectFilter) q.set('project', projectFilter);
    if (accountFilter) q.set('account', accountFilter);
    fetch(`/api/usage/heatmap?${q}`, { signal: ac.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<UsageHeatmapResponse>;
      })
      .then((hm) => {
        if (!ac.signal.aborted) {
          setHeatmap(hm);
          setHeatmapKey(heatmapQueryKey);
        }
      })
      .catch((e: Error) => {
        if (!ac.signal.aborted && e.name !== 'AbortError') {
          setHeatmap(null);
          setHeatmapKey('');
        }
      });
    return () => ac.abort();
  }, [visible, section, showHeatmap, scope, clientTz, agentFilter, projectFilter, accountFilter, report?.indexing?.indexVersion, report?.indexing?.syncedShoalGen, selectedTaskId, heatmapQueryKey]);

  const openDayDrill = useCallback((isoDay: string, triggerEl?: HTMLElement | null) => {
    lastDrillTriggerRef.current = triggerEl ?? (document.activeElement as HTMLElement | null);
    savedScrollTopRef.current = statsRef.current?.scrollTop ?? 0;
    setDrillDay(isoDay);
  }, []);

  const closeDayDrill = useCallback(() => {
    setDrillDay(null);
    requestAnimationFrame(() => {
      if (statsRef.current) statsRef.current.scrollTop = savedScrollTopRef.current;
      lastDrillTriggerRef.current?.focus?.();
    });
  }, []);

  const triggerVerifyRescan = useCallback(async () => {
    if (rescanning) return;
    setRescanning(true);
    try {
      const res = await fetch('/api/usage/rescan', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'verify' }),
      });
      if (!res.ok) {
        const b = await res.json().catch(() => ({}));
        throw new Error(b?.error ?? `HTTP ${res.status}`);
      }
      setTick((n) => n + 1);
      onNotice?.('全本机 Token 索引已完成无损校对刷新');
    } catch (e) {
      onNotice?.(`校对重扫失败：${(e as Error).message}`);
    } finally {
      setRescanning(false);
    }
  }, [rescanning, onNotice]);

  // Keyboard shortcuts (1-6 presets, T/C/S trend metric, R refresh, Esc close overlays)
  useEffect(() => {
    if (!visible || selectedTaskId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) {
        if (e.key === 'Escape') target.blur();
        return;
      }
      if (e.key === 'Escape') {
        if (drillDay) { e.preventDefault(); closeDayDrill(); return; }
        if (provenanceOpen) { e.preventDefault(); setProvenanceOpen(false); return; }
        return;
      }
      if (section !== 'all' || drillDay) return;
      const presetMap: Record<string, Preset> = { '1': 'all', '2': 'today', '3': 'yesterday', '4': '7d', '5': '30d', '6': '1y' };
      if (presetMap[e.key]) {
        e.preventDefault();
        setPreset(presetMap[e.key]);
        return;
      }
      const lower = e.key.toLowerCase();
      if (lower === 't') { e.preventDefault(); setTrendMetric('tokens'); }
      else if (lower === 'c') { e.preventDefault(); setTrendMetric('cost'); }
      else if (lower === 's') { e.preventDefault(); setTrendMetric('sessions'); }
      else if (lower === 'r') { e.preventDefault(); setTick((n) => n + 1); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [visible, selectedTaskId, section, drillDay, provenanceOpen, closeDayDrill]);

  const currentRange = rangeOf(preset, start, end, Date.now());
  const currentRangeLabel = preset === 'custom'
    ? `${start} 至 ${end}`
    : PRESETS.find(([p]) => p === preset)?.[1] ?? '当前时段';

  const total = report?.total;
  const rows = (group === 'byAccount' ? report?.byAccount : report?.[group]) ?? [];
  const rankRows = (rankDim === 'byAccount' ? report?.byAccount : report?.[rankDim]) ?? [];
  const sum = total ? usageTotal(total) : 0;
  const summary = report?.summary;
  const indexing = report?.indexing;
  const enabledQuotaKeys = new Set(agents.map((id) => quotaKeyOf(id, cliTools)));
  const providerOptions = quotaDisplayAgents(quota, cliTools).filter(
    (a) => a !== 'fake' && (enabledQuotaKeys.has(a) || liveWindows(quota[a], now).length > 0),
  );
  const effectiveProviderFilter = providerFilter === 'all' || providerOptions.includes(providerFilter) ? providerFilter : 'all';

  const hasActiveFilters = Boolean(agentFilter || projectFilter || accountFilter);
  const sparkPoints = useMemo(() => {
    const pts = report?.daily ?? [];
    return pts.slice(-24).map((d) => usageTotal(d));
  }, [report?.daily]);

  return (
    <section className="stats" ref={statsRef} data-testid="stats-view" hidden={!visible}>
      <div className="stats-inner">
        {selectedTaskId ? (
          <TaskUsageDetail
            taskId={selectedTaskId}
            rangeFrom={currentRange.from}
            rangeTo={currentRange.to}
            rangeLabel={currentRangeLabel}
            cliTools={cliTools}
            onBack={() => setSelectedTaskId(null)}
            onSelectTask={(nextId) => setSelectedTaskId(nextId)}
            onOpenInWorkbench={onOpenSession}
            onRelayTask={onRelayTask}
          />
        ) : (
        <>
          {/* Top Header Bar */}
          <div className="stats-top-bar">
            <div className="stats-breadcrumb">
              <span className="stats-page-title">用量与配额</span>
              {section === 'all' && report && (
                <span className="stats-status-pill" title={`时区：${report.tz ?? clientTz}${report.since ? ` · 最早记录 ${new Date(report.since).toLocaleDateString('zh-CN')}` : ''}`}>
                  <span className={`stats-status-dot ${indexing?.scanning ? 'is-scanning' : 'is-ready'}`} />
                  {indexing?.scanning
                    ? `后台索引中 ${indexing.scannedFiles}/${indexing.totalFiles}`
                    : `${full(summary?.sessions ?? 0)} 会话 · ${(report.byAgent?.length ?? 0)} 个 CLI · ${clock(report.scannedAt)}`}
                </span>
              )}
              {section === 'limits' && providerOptions.length > 0 && (
                <PrivacySelect
                  testId="quota-provider-filter"
                  ariaLabel="按厂商筛选配额"
                  value={effectiveProviderFilter === 'all' ? '' : effectiveProviderFilter}
                  allLabel="全部厂商"
                  options={providerOptions.map((a) => ({ key: a, label: agentLabel(a, cliTools) }))}
                  onChange={(v) => setProviderFilter(v || 'all')}
                />
              )}
            </div>

            <div className="stats-top-actions">
              {section === 'all' && (
                <>
                  <span className="seg stats-scope-seg" role="radiogroup" aria-label="统计口径">
                    <button
                      type="button"
                      role="radio"
                      aria-checked={scope === 'all'}
                      className={`ghost seg-btn ${scope === 'all' ? 'on' : ''}`}
                      data-testid="scope-all"
                      title="合并 Shoal 工作台与本机各 CLI 全部历史日志"
                      onClick={() => setScope('all')}
                    >全本机</button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={scope === 'shoal'}
                      className={`ghost seg-btn ${scope === 'shoal' ? 'on' : ''}`}
                      data-testid="scope-shoal"
                      title="仅统计通过 Shoal 工作台启动的会话"
                      onClick={() => setScope('shoal')}
                    >仅 Shoal</button>
                  </span>
                  <div className="stats-prov-wrap" ref={provWrapRef}>
                    <button
                      type="button"
                      className={`ghost stats-tool-btn ${provenanceOpen ? 'on' : ''}`}
                      data-testid="stats-provenance-btn"
                      onClick={() => setProvenanceOpen((v) => !v)}
                    >
                      数据说明
                      {(indexing?.unverifiedForkCount ?? 0) > 0 && (
                        <span className="stats-prov-badge">{indexing!.unverifiedForkCount}</span>
                      )}
                    </button>
                    {provenanceOpen && (
                      <ProvenancePopover
                        report={report}
                        rescanning={rescanning}
                        onRescan={() => void triggerVerifyRescan()}
                        onClose={() => setProvenanceOpen(false)}
                      />
                    )}
                  </div>
                  <button
                    type="button"
                    className="ghost stats-tool-btn"
                    data-testid="stats-refresh-btn"
                    title="刷新统计（快捷键 R）"
                    disabled={loading}
                    onClick={() => setTick((n) => n + 1)}
                  >
                    {loading ? '刷新中…' : '刷新'}
                  </button>
                </>
              )}
              <span className="seg stats-section-tabs" role="tablist" aria-label="统计维度">
                {([['all', '总览'], ['limits', '订阅配额'], ['audit', '异常审计']] as const).map(([k, label]) => (
                  <button
                    key={k}
                    type="button"
                    role="tab"
                    aria-selected={section === k}
                    className={`ghost seg-btn ${section === k ? 'on' : ''}`}
                    data-testid={`stats-sec-${k}`}
                    onClick={() => setSection(k)}
                  >
                    {label}
                  </button>
                ))}
              </span>
            </div>
          </div>

          {section === 'audit' && (
            <UsageAuditPanel
              visible={visible && section === 'audit'}
              projects={projects}
              agents={agents}
              cliTools={cliTools}
              onSelectTask={(id) => setSelectedTaskId(id)}
              onOpenSession={onOpenSession}
              onNotice={onNotice}
            />
          )}

          {section === 'limits' && (
            <QuotaDashboard
              quota={quota}
              agents={agents}
              cliTools={cliTools}
              now={now}
              mode={quotaMode}
              providerFilter={effectiveProviderFilter}
              compact={false}
              refreshing={refreshingQuota}
              onModeChange={onQuotaModeChange}
              onRefresh={onRefreshQuota}
            />
          )}

          {section === 'all' && (
            <>
              {/* Filter & Time Preset Bar */}
              <div className="stats-controls-bar">
                <div className="stats-filters" role="group" aria-label="时间范围">
                  {PRESETS.map(([p, label, kbd]) => (
                    <button
                      key={p}
                      type="button"
                      className={`seg ${preset === p ? 'on' : ''}`}
                      aria-pressed={preset === p}
                      data-testid={`range-${p}`}
                      title={kbd ? `${label}（快捷键 ${kbd}）` : label}
                      onClick={() => setPreset(p)}
                    >
                      {label}
                    </button>
                  ))}
                  {preset === 'custom' && (
                    <span className="stats-custom">
                      <input type="date" aria-label="开始日期" data-testid="range-start" value={start} max={end} onChange={(e) => setStart(e.target.value)} />
                      <span className="muted">至</span>
                      <input type="date" aria-label="结束日期" data-testid="range-end" value={end} min={start} onChange={(e) => setEnd(e.target.value)} />
                    </span>
                  )}
                </div>

                <div className="stats-dim-filters">
                  <PrivacySelect
                    testId="filter-agent"
                    ariaLabel="筛选 Agent"
                    value={agentFilter}
                    allLabel="全部 Agent"
                    options={report?.filters?.agents ?? []}
                    onChange={setAgentFilter}
                  />
                  <PrivacySelect
                    testId="filter-project"
                    ariaLabel="筛选项目"
                    value={projectFilter}
                    allLabel="全部项目"
                    options={report?.filters?.projects ?? []}
                    projects={projects}
                    onChange={setProjectFilter}
                  />
                  {(report?.filters?.accounts?.length ?? 0) > 1 && (
                    <PrivacySelect
                      testId="filter-account"
                      ariaLabel="筛选账号"
                      value={accountFilter}
                      allLabel="全部账号"
                      options={report?.filters?.accounts ?? []}
                      onChange={setAccountFilter}
                    />
                  )}
                  {hasActiveFilters && (
                    <button
                      type="button"
                      className="ghost stats-clear-filter"
                      data-testid="filter-clear"
                      onClick={() => { setAgentFilter(''); setProjectFilter(''); setAccountFilter(''); }}
                    >清除筛选</button>
                  )}
                </div>
              </div>

              {error && <div className="form-error">{error}</div>}

              <div className={`stats-body ${loading && report ? 'refreshing' : ''} ${report && reportKey && reportKey !== reportQueryKey ? 'is-stale' : ''}`}>
                {/* 4 Executive KPI Cards */}
                {total && (
                  <div className="kpi-grid" data-testid="usage-tiles">
                    {/* Card 1: Total Tokens + Sparkline */}
                    <div className="kpi-card hero">
                      <div className="kpi-head">
                        <span className="kpi-label">{preset === 'all' ? '累计总 Token' : `${currentRangeLabel} Token`}</span>
                        {sparkPoints.length >= 2 && <MiniSparkline values={sparkPoints} />}
                      </div>
                      <div className="kpi-val-wrap" title={full(sum)}>
                        <span className="kpi-value" data-testid="usage-total">{fmt(sum)}</span>
                      </div>
                      <div className="kpi-foot">
                        <span>输入 {fmt(total.input)} · 输出 {fmt(total.output)}</span>
                        {(total.unallocated ?? 0) > 0 && (
                          <span className="kpi-pill-muted" title="来自早期聚合汇总，无输入/输出分项">含早期补全 {fmt(total.unallocated!)}</span>
                        )}
                      </div>
                    </div>

                    {/* Card 2: API Equivalent Estimate (Neutral High-Contrast — NOT --signal amber) */}
                    <div
                      className="kpi-card"
                      title={
                        summary?.costCoverageRatio !== null && summary?.costCoverageRatio !== undefined
                          ? `公开 API 均价表 v${summary.pricingVersion}，已定价覆盖 ${pct(summary.costCoverageRatio)}（${fmt(summary.pricedTokens)} Token）；无公开价模型与早期未分项 Token 不参与估算`
                          : '暂无可按公开 API 价格估算的模型用量'
                      }
                    >
                      <div className="kpi-head">
                        <span className="kpi-label">API 等值估算</span>
                        {summary?.costCoverageRatio !== null && summary?.costCoverageRatio !== undefined && (
                          <span className="kpi-pill-muted">覆盖 {pct(summary.costCoverageRatio)}</span>
                        )}
                      </div>
                      <div className="kpi-val-wrap">
                        <span className="kpi-value kpi-value-cost" data-testid="usage-cost">{formatUsd(summary?.costUsd)}</span>
                      </div>
                      <div className="kpi-foot">
                        <span>
                          {summary?.costCoverageRatio !== null && summary?.costCoverageRatio !== undefined && summary.costCoverageRatio < 0.5
                            ? '仅含已公开定价模型 · 其余无公开价'
                            : '公开 API 均价估算 · 非订阅账单'}
                        </span>
                      </div>
                    </div>

                    {/* Card 3: Active Sessions & Requests */}
                    <div className="kpi-card">
                      <div className="kpi-head">
                        <span className="kpi-label">活跃会话与请求</span>
                        {summary && summary.activeDays > 0 && (
                          <span className="kpi-pill-muted">{summary.activeDays} 活跃天</span>
                        )}
                      </div>
                      <div className="kpi-val-wrap">
                        <span className="kpi-value" data-testid="usage-sessions">
                          {full(summary?.sessions ?? report?.byTask.length ?? 0)}
                        </span>
                        <span className="kpi-unit">会话</span>
                      </div>
                      <div className="kpi-foot">
                        <span><strong data-testid="usage-requests">{full(total.requests)}</strong> 次模型响应</span>
                        {total.reasoning > 0 && <span>· 推理 {fmt(total.reasoning)}</span>}
                      </div>
                    </div>

                    {/* Card 4: Input Cache Hit Rate */}
                    <div className="kpi-card">
                      <div className="kpi-head">
                        <span className="kpi-label">输入缓存命中率</span>
                        <span className="kpi-pill-muted">仅可核对精确输入</span>
                      </div>
                      <div className="kpi-val-wrap">
                        <span className="kpi-value" data-testid="usage-hit-rate">{pct(hitRate(total))}</span>
                      </div>
                      <div className="kpi-bar-track" aria-hidden="true">
                        <div className="kpi-bar-fill" style={{ width: `${Math.min(100, Math.round((hitRate(total) ?? 0) * 100))}%` }} />
                      </div>
                      <div className="kpi-foot">
                        <span>缓存读 {fmt(total.cacheRead)} · 写 {fmt(total.cacheWrite)}</span>
                      </div>
                    </div>
                  </div>
                )}

                {/* Annual Activity Water-Depth Heatmap */}
                {showHeatmap && heatmap && heatmap.days.length > 0 && (
                  <AnnualHeatmapCard
                    heatmap={heatmap}
                    stale={Boolean(heatmapKey && heatmapKey !== heatmapQueryKey)}
                    onSelectDay={(d, el) => openDayDrill(d, el)}
                  />
                )}

                {/* Core 2-Column Row: Trend Chart + Visual Dimension Ranking */}
                {report && (
                  <div className="stats-core-grid">
                    <div className="card trend-card">
                      <div className="card-head">
                        <div className="card-head-left">
                          <span className="card-title">用量趋势</span>
                          <span className="card-sub-hint">点击柱条查看当日会话</span>
                        </div>
                        <div className="card-head-right">
                          <span className="seg stats-metric-seg" role="tablist" aria-label="趋势指标">
                            {([['tokens', 'Token', 'T'], ['cost', '估算成本', 'C'], ['sessions', preset === 'today' || preset === 'yesterday' ? '响应' : '会话', 'S']] as const).map(([m, lbl, k]) => (
                              <button
                                key={m}
                                type="button"
                                role="tab"
                                aria-selected={trendMetric === m}
                                className={`ghost seg-btn ${trendMetric === m ? 'on' : ''}`}
                                data-testid={`trend-metric-${m}`}
                                title={`${lbl}（快捷键 ${k}）`}
                                onClick={() => setTrendMetric(m)}
                              >{lbl}</button>
                            ))}
                          </span>
                          {trendMetric === 'tokens' && <Legend hasUnallocated={(total?.unallocated ?? 0) > 0} />}
                        </div>
                      </div>
                      <Trend
                        report={report}
                        metric={trendMetric}
                        onSelectDay={(d, el) => openDayDrill(d, el)}
                      />
                    </div>

                    <div className="card ranking-card">
                      <div className="card-head">
                        <span className="card-title">维度排行</span>
                        <span className="segs" role="tablist" aria-label="排行维度">
                          {RANK_DIMS.map(([dim, label]) => (
                            <button
                              key={dim}
                              type="button"
                              role="tab"
                              aria-selected={rankDim === dim}
                              className={`seg ${rankDim === dim ? 'on' : ''}`}
                              onClick={() => setRankDim(dim)}
                            >{label}</button>
                          ))}
                        </span>
                      </div>
                      <VisualRankingList
                        rows={rankRows}
                        dim={rankDim}
                        sum={sum}
                        projects={projects}
                        onSelectTask={(tid) => setSelectedTaskId(tid)}
                        onFilterPick={(key) => {
                          if (rankDim === 'byAgent') setAgentFilter((cur) => (cur === key ? '' : key));
                          else if (rankDim === 'byProject') setProjectFilter((cur) => (cur === key ? '' : key));
                          else if (rankDim === 'byAccount') setAccountFilter((cur) => (cur === key ? '' : key));
                        }}
                      />
                    </div>
                  </div>
                )}

                {/* Bottom 2-Column Row: Token Composition + Compact Quota Snapshot */}
                {report && total && (
                  <div className="stats-bottom-grid">
                    <div className="card composition-card">
                      <div className="card-head">
                        <span className="card-title">Token 构成</span>
                        <span className="card-sub-hint">输入不含缓存，输出含推理</span>
                      </div>
                      <TokenCompositionBar total={total} />
                    </div>

                    <div className="card quota-mini-card">
                      <div className="card-head">
                        <span className="card-title">订阅配额快照</span>
                        <button
                          type="button"
                          className="link stats-jump-limits"
                          onClick={() => setSection('limits')}
                        >
                          配额详情 →
                        </button>
                      </div>
                      <QuotaDashboard
                        quota={quota}
                        agents={agents}
                        cliTools={cliTools}
                        now={now}
                        mode={quotaMode}
                        providerFilter="all"
                        compact={true}
                        refreshing={refreshingQuota}
                        onModeChange={onQuotaModeChange}
                        onRefresh={onRefreshQuota}
                      />
                    </div>
                  </div>
                )}

                {/* Complete Multi-Column Breakdown Table (preserves vendor grouping & TaskUsageDetail drill-down) */}
                {report && (
                  <div className="card">
                    <div className="card-head">
                      <span className="card-title">完整分组明细</span>
                      <span className="segs" role="tablist" aria-label="分组方式">
                        {GROUPS.map(([g, label]) => (
                          <button
                            key={g}
                            type="button"
                            role="tab"
                            aria-selected={group === g}
                            className={`seg ${group === g ? 'on' : ''}`}
                            data-testid={`group-${g}`}
                            onClick={() => setGroup(g)}
                          >
                            按{label}
                          </button>
                        ))}
                      </span>
                    </div>
                    {rows.length ? (
                      <UsageTable
                        rows={rows}
                        group={group}
                        sum={sum}
                        projects={projects}
                        onSelectTask={(id) => setSelectedTaskId(id)}
                      />
                    ) : (
                      <div className="stats-empty">这个时间段没有 token 记录。</div>
                    )}
                  </div>
                )}

                <p className="stats-foot">
                  {scope === 'all'
                    ? '全本机口径合并 Shoal 工作台会话与本机原生 CLI 历史日志（Claude Code、Codex、Antigravity、Pi、Kimi Code、Gemini CLI、Factory Droid、DeepSeek Harness），只读扫描并在后台独立 SQLite 索引。'
                    : '仅 Shoal 口径统计通过工作台启动的会话，与单任务诊断面板完全一致。'}
                  {' '}点击热力图日期或柱条可下钻查看当日会话；点击「按任务」中的任意任务可进入上下文流转与异常诊断。
                  {summary?.approximateBoundary && ' 当前时区或起止边界含历史整点小时桶，跨界时段为近似归属。'}
                </p>
              </div>
            </>
          )}
        </>
        )}
      </div>

      {drillDay && (
        <DayDrilldownDrawer
          day={drillDay}
          tz={clientTz}
          scope={scope}
          agent={agentFilter}
          project={projectFilter}
          account={accountFilter}
          projects={projects}
          onClose={closeDayDrill}
          onSelectTask={(tid) => {
            setDrillDay(null);
            setSelectedTaskId(tid);
          }}
        />
      )}
    </section>
  );
}

// ---- Custom Privacy-Aware Dropdown (replaces native <select> so data-private works everywhere) ----

function PrivacySelect({
  testId,
  ariaLabel,
  value,
  allLabel,
  options,
  projects,
  onChange,
}: {
  testId: string;
  ariaLabel: string;
  value: string;
  allLabel: string;
  options: UsageFilterOption[];
  projects?: readonly Project[];
  onChange(val: string): void;
}) {
  const [open, setOpen] = useState(false);
  const [focusIdx, setFocusIdx] = useState(0);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const optRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const privacy = usePrivacyState();
  const projectsById = useMemo(() => new Map((projects ?? []).map((p) => [p.id, p])), [projects]);

  const totalCount = options.length + 1;

  useEffect(() => {
    if (!open) return;
    const selectedIdx = value ? Math.max(0, options.findIndex((o) => o.key === value) + 1) : 0;
    setFocusIdx(selectedIdx);
    requestAnimationFrame(() => {
      optRefs.current[selectedIdx]?.focus();
    });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const moveFocus = (next: number) => {
    const clamped = ((next % totalCount) + totalCount) % totalCount;
    setFocusIdx(clamped);
    optRefs.current[clamped]?.focus();
  };

  const handleMenuKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); moveFocus(focusIdx + 1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); moveFocus(focusIdx - 1); }
    else if (e.key === 'Home') { e.preventDefault(); moveFocus(0); }
    else if (e.key === 'End') { e.preventDefault(); moveFocus(totalCount - 1); }
    else if (e.key === 'Tab') { setOpen(false); }
  };

  const activeOpt = options.find((o) => o.key === value);
  const isOptPrivate = (opt: UsageFilterOption): string | undefined => {
    if (projects) {
      const p = projectsById.get(opt.key);
      return projectPrivacyAttr(p);
    }
    return opt.private ? 'project' : undefined;
  };
  const activePrivate = activeOpt ? isOptPrivate(activeOpt) : undefined;
  const hideActiveTitle = Boolean(
    activeOpt && activePrivate !== undefined && (activePrivate === 'project' ? privacy.on : privacy.full),
  );

  return (
    <div className="pselect" ref={wrapRef} data-testid={testId}>
      <button
        ref={triggerRef}
        type="button"
        className={`pselect-trigger ${value ? 'has-val' : ''}`}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={hideActiveTitle ? undefined : (activeOpt?.label ?? allLabel)}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        <span className="pselect-label" data-private={activePrivate}>
          {activeOpt ? activeOpt.label : allLabel}
        </span>
        <svg className="pselect-chev" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 6.5L8 10l3.5-3.5" /></svg>
      </button>
      {open && (
        <div className="pselect-menu" role="listbox" aria-label={ariaLabel} onKeyDown={handleMenuKeyDown}>
          <button
            ref={(el) => { optRefs.current[0] = el; }}
            type="button"
            role="option"
            aria-selected={!value}
            className={`pselect-opt ${!value ? 'on' : ''} ${focusIdx === 0 ? 'is-focused' : ''}`}
            onMouseEnter={() => setFocusIdx(0)}
            onClick={() => { onChange(''); setOpen(false); triggerRef.current?.focus(); }}
          >
            <span>{allLabel}</span>
          </button>
          {options.map((opt, idx) => {
            const optIndex = idx + 1;
            const pAttr = isOptPrivate(opt);
            return (
              <button
                key={opt.key}
                ref={(el) => { optRefs.current[optIndex] = el; }}
                type="button"
                role="option"
                aria-selected={value === opt.key}
                className={`pselect-opt ${value === opt.key ? 'on' : ''} ${focusIdx === optIndex ? 'is-focused' : ''}`}
                onMouseEnter={() => setFocusIdx(optIndex)}
                onClick={() => { onChange(opt.key); setOpen(false); triggerRef.current?.focus(); }}
              >
                <span className="pselect-opt-text" data-private={pAttr}>{opt.label}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ---- Data Provenance Popover (transparent sources, T3 partial note, & unverifiedForkTokens pool) ----

function ProvenancePopover({
  report,
  rescanning,
  onRescan,
  onClose,
}: {
  report: UsageReport | null;
  rescanning: boolean;
  onRescan(): void;
  onClose(): void;
}) {
  const [showForks, setShowForks] = useState(false);
  const idx = report?.indexing;
  const sum = report?.summary;
  return (
    <div className="stats-prov-pop" data-testid="stats-provenance-popover" role="dialog" aria-label="统计口径与数据来源说明">
      <div className="prov-head">
        <strong>数据来源与口径说明</strong>
        <button type="button" className="icon-btn" aria-label="关闭" onClick={onClose}>×</button>
      </div>
      <div className="prov-sec">
        <div className="prov-k">已探测本机原生日志源</div>
        <div className="prov-tags">
          {(idx?.sourcesDetected?.length ? idx.sourcesDetected : ['claude', 'codex', 'agy', 'pi']).map((s) => (
            <span key={s} className="prov-tag">{agentLabel(s)}</span>
          ))}
        </div>
      </div>
      <div className="prov-sec">
        <div className="prov-k">API 等值估算规则（价格表 v{sum?.pricingVersion ?? PRICING_TABLE_VERSION}）</div>
        <p className="prov-p">
          仅按各模型公开 API 均价估算，供消耗规模参考，不代表订阅实际账单。无公开价模型（如 Gemini 4 / Claude 5 / GPT-6 等订阅模型）与无分项早期聚合标为未定价，不参与伪造估算；可在 <code>pricing-overrides.json</code> 中自定义单价。旧小时桶内不额外拆分 1 小时缓存写入或超长上下文阶梯价。
        </p>
      </div>
      {(idx?.partialDaysCount ?? 0) > 0 || (sum?.partialTokens ?? 0) > 0 ? (
        <div className="prov-sec">
          <div className="prov-k">早期历史聚合补全</div>
          <p className="prov-p">
            对已被 CLI 清理原始日志的早期时段，按残差补入 Claude <code>stats-cache.json</code>（仅含非缓存输入+输出）与 Codex 根线程汇总（共 {fmt(sum?.partialTokens ?? 0)} Token），归入「早期聚合」且不污染缓存命中率。
          </p>
        </div>
      ) : null}
      {(idx?.unverifiedForkCount ?? 0) > 0 && (
        <div className="prov-sec prov-sec-warn">
          <div className="prov-k">
            待核对已归档子会话池（未计入主总额）
          </div>
          <p className="prov-p">
            检测到 <strong>{idx!.unverifiedForkCount}</strong> 条 Codex 早期子线程原始 rollout 已清理、仅存于 <code>state_5.sqlite</code>，账面累计 <strong>{fmt(idx!.unverifiedForkTokens)}</strong> Token。因无法验证是否含父线程上下文继承量，为防虚高尖峰已单独隔离。
          </p>
          {idx?.unverifiedForks && idx.unverifiedForks.length > 0 && (
            <>
              <button type="button" className="link prov-toggle" onClick={() => setShowForks((v) => !v)}>
                {showForks ? '收起明细' : `查看前 ${Math.min(10, idx.unverifiedForks.length)} 条待核对记录`}
              </button>
              {showForks && (
                <div className="prov-fork-list">
                  {idx.unverifiedForks.slice(0, 10).map((f) => (
                    <div key={f.threadId} className="prov-fork-row">
                      <span className="prov-fork-id">{f.threadId.slice(0, 8)}</span>
                      <span className="prov-fork-date">{f.createdAt ? new Date(f.createdAt).toLocaleDateString('zh-CN') : '—'}</span>
                      <span className="prov-fork-tok">{fmt(f.tokensUsed)}</span>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      )}
      <div className="prov-actions">
        <button type="button" className="ghost prov-rescan-btn" disabled={rescanning} onClick={onRescan}>
          {rescanning ? '校对重扫中…' : '无损校对重扫'}
        </button>
        <span className="prov-ver">索引 v{idx?.indexVersion ?? 1} · 代际 #{idx?.syncedShoalGen ?? 0}</span>
      </div>
    </div>
  );
}

// ---- Mini SVG Sparkline inside Total Tokens KPI Card ----

function MiniSparkline({ values }: { values: number[] }) {
  const max = Math.max(1, ...values);
  const w = 78;
  const h = 24;
  const pts = values.map((v, i) => {
    const x = values.length === 1 ? w : (i / (values.length - 1)) * (w - 4) + 2;
    const y = h - 3 - (v / max) * (h - 6);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
  return (
    <svg className="kpi-spark" width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden="true">
      <polyline points={pts} fill="none" stroke="#78b3ff" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

// ---- Annual Activity Water-Depth Heatmap (Native SVG, Dynamic 52-53 Columns, Keyboard Accessible) ----

const HEATMAP_LEVELS = ['#151B2E', '#1E3A5F', '#2F6396', '#5694D8', '#B8D9FF'] as const;

function AnnualHeatmapCard({
  heatmap,
  stale = false,
  onSelectDay,
}: {
  heatmap: UsageHeatmapResponse;
  stale?: boolean;
  onSelectDay(day: string, el: HTMLElement | null): void;
}) {
  const [hoverCell, setHoverCell] = useState<{ cell: UsageHeatmapDay; x: number; y: number } | null>(null);
  const cellRefs = useRef<Map<number, SVGGElement>>(new Map());

  // Align leading padding so columns correspond to Sun..Sat calendar weeks dynamically (52–53 weeks).
  const { grid, monthLabels, weekCount, firstValidIdx, lastValidIdx } = useMemo(() => {
    const first = heatmap.days[0];
    if (!first) {
      return {
        grid: [] as Array<UsageHeatmapDay | null>,
        monthLabels: [] as Array<{ col: number; label: string }>,
        weekCount: 0,
        firstValidIdx: -1,
        lastValidIdx: -1,
      };
    }
    const [y, m, d] = first.day.split('-').map(Number);
    const startDow = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0=Sun..6=Sat
    const padded: Array<UsageHeatmapDay | null> = Array.from({ length: startDow }, () => null);
    for (const item of heatmap.days) padded.push(item);
    const weeks = Math.ceil(padded.length / 7);
    const labels: Array<{ col: number; label: string }> = [];
    let lastMonth = '';
    for (let col = 0; col < weeks; col++) {
      const firstInWeek = padded.slice(col * 7, col * 7 + 7).find((x): x is UsageHeatmapDay => x !== null);
      if (!firstInWeek) continue;
      const ym = firstInWeek.day.slice(0, 7);
      if (ym !== lastMonth) {
        lastMonth = ym;
        labels.push({ col, label: `${Number(firstInWeek.day.slice(5, 7))}月` });
      }
    }
    return {
      grid: padded,
      monthLabels: labels,
      weekCount: weeks,
      firstValidIdx: startDow,
      lastValidIdx: padded.length - 1,
    };
  }, [heatmap.days]);

  const [activeIdx, setActiveIdx] = useState<number>(-1);
  const effectiveActiveIdx = activeIdx >= firstValidIdx && activeIdx <= lastValidIdx && grid[activeIdx]
    ? activeIdx
    : lastValidIdx;

  const focusCell = (targetIdx: number) => {
    if (firstValidIdx < 0 || lastValidIdx < 0) return;
    const clamped = Math.max(firstValidIdx, Math.min(lastValidIdx, targetIdx));
    if (!grid[clamped]) return;
    setActiveIdx(clamped);
    cellRefs.current.get(clamped)?.focus();
  };

  const cellSize = 12;
  const gap = 3;
  const step = cellSize + gap;
  const padL = 26;
  const padT = 18;
  const svgW = padL + weekCount * step + 4;
  const svgH = padT + 7 * step + 4;

  return (
    <div className={`card heatmap-card ${stale ? 'is-stale' : ''}`} data-testid="usage-heatmap" aria-busy={stale || undefined}>
      <div className="card-head">
        <div className="card-head-left">
          <span className="card-title">年度活动</span>
          <span className="card-sub-hint">
            近一年 {heatmap.activeDays} 个活跃日 · 共 {fmt(heatmap.totalTokens)} Token（点击日期下钻，方向键切换格子）
          </span>
        </div>
        <div className="heatmap-legend" aria-label="热力图图例">
          <span className="hm-leg-empty" title="当日无 Token 记录">
            <span className="hm-leg-swatch is-empty" /> 无记录
          </span>
          <span className="hm-leg-sep" />
          <span className="hm-leg-txt">少</span>
          {HEATMAP_LEVELS.slice(1).map((c, idx) => (
            <span key={idx} className="hm-leg-swatch" style={{ background: c }} />
          ))}
          <span className="hm-leg-txt">多</span>
          <span className="hm-leg-sep" />
          <span className="hm-leg-partial" title="当日含早期日志聚合补全">
            <span className="hm-dot-demo" /> 含补全
          </span>
        </div>
      </div>

      <div className="heatmap-scroll" onPointerLeave={() => setHoverCell(null)}>
        <svg className="hm-svg" viewBox={`0 0 ${svgW} ${svgH}`} role="img" aria-label={`近一年每日 Token 活跃热力图，共 ${heatmap.activeDays} 个活跃日`}>
          <defs>
            <pattern id="hm-empty-hatch" width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <rect width="4" height="4" fill="#131828" />
              <line x1="0" y1="0" x2="0" y2="4" stroke="rgba(255,255,255,0.085)" strokeWidth="1" />
            </pattern>
          </defs>
          {/* Month labels */}
          {monthLabels.map((ml) => (
            <text key={`${ml.col}-${ml.label}`} x={padL + ml.col * step} y={11} className="hm-label">
              {ml.label}
            </text>
          ))}
          {/* Weekday labels */}
          {([1, 3, 5] as const).map((dow) => (
            <text key={dow} x={padL - 6} y={padT + dow * step + cellSize - 2} textAnchor="end" className="hm-label">
              {dow === 1 ? '一' : dow === 3 ? '三' : '五'}
            </text>
          ))}
          {/* Day cells (roving tabindex for keyboard accessibility) */}
          {grid.map((cell, idx) => {
            if (!cell) return null;
            const col = Math.floor(idx / 7);
            const row = idx % 7;
            const x = padL + col * step;
            const y = padT + row * step;
            const fill = cell.level === 0 ? 'url(#hm-empty-hatch)' : HEATMAP_LEVELS[cell.level];
            const isPartial = cell.completeness === 'partial' && cell.total > 0;
            return (
              <g
                key={cell.day}
                ref={(el) => {
                  if (el) cellRefs.current.set(idx, el);
                  else cellRefs.current.delete(idx);
                }}
                className="hm-cell-g"
                tabIndex={stale ? -1 : (idx === effectiveActiveIdx ? 0 : -1)}
                role="button"
                aria-disabled={stale || undefined}
                aria-label={`${cell.day}：${full(cell.total)} Token，${cell.sessions} 会话`}
                onPointerEnter={() => !stale && setHoverCell({ cell, x, y })}
                onFocus={() => { if (!stale) { setActiveIdx(idx); setHoverCell({ cell, x, y }); } }}
                onClick={(e) => { if (!stale) { setActiveIdx(idx); onSelectDay(cell.day, e.currentTarget as unknown as HTMLElement); } }}
                onKeyDown={(e) => {
                  if (stale) return;
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelectDay(cell.day, e.currentTarget as unknown as HTMLElement);
                  } else if (e.key === 'ArrowLeft') {
                    e.preventDefault();
                    focusCell(idx - 7);
                  } else if (e.key === 'ArrowRight') {
                    e.preventDefault();
                    focusCell(idx + 7);
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    focusCell(idx - 1);
                  } else if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    focusCell(idx + 1);
                  } else if (e.key === 'Home') {
                    e.preventDefault();
                    focusCell(firstValidIdx);
                  } else if (e.key === 'End') {
                    e.preventDefault();
                    focusCell(lastValidIdx);
                  }
                }}
              >
                <rect
                  x={x}
                  y={y}
                  width={cellSize}
                  height={cellSize}
                  rx={2.5}
                  fill={fill}
                  className={`hm-cell lv-${cell.level}`}
                />
                {isPartial && (
                  <circle cx={x + cellSize - 2.6} cy={y + 2.6} r={1.4} fill="#eef1fa" opacity={0.8} pointerEvents="none" />
                )}
              </g>
            );
          })}
        </svg>

        {hoverCell && (
          <div
            className="hm-tooltip"
            style={{
              left: Math.min(Math.max(8, hoverCell.x - 40), Math.max(8, svgW - 190)),
              top: hoverCell.y > 70 ? hoverCell.y - 54 : hoverCell.y + cellSize + 8,
            }}
          >
            <div className="hm-tt-day">{hoverCell.cell.day}</div>
            <div className="hm-tt-meta">
              <strong>{fmt(hoverCell.cell.total)}</strong> Token · {hoverCell.cell.sessions} 会话
              {hoverCell.cell.costUsd !== null && <> · {formatUsd(hoverCell.cell.costUsd)}</>}
            </div>
            {hoverCell.cell.completeness === 'partial' && hoverCell.cell.total > 0 && (
              <div className="hm-tt-note">含早期日志聚合补全</div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// ---- Legend & Interactive Multi-Metric Trend Chart (Native SVG) ----

function Legend({ hasUnallocated }: { hasUnallocated: boolean }) {
  return (
    <span className="legend">
      {SERIES.filter((s) => s.key !== 'unallocated' || hasUnallocated).map((s) => (
        <span key={s.key} className="legend-item"><span className="swatch" style={{ background: s.color }} />{s.label}</span>
      ))}
    </span>
  );
}

interface Column {
  t: number;
  day?: string;
  c: UsageCounts;
  costUsd: number;
  sessions: number;
}

function buildTrendColumns(r: UsageReport): { cols: Column[]; hourly: boolean } {
  const now = Date.now();
  const from = r.from ?? (r.since !== null ? midnight(r.since) : midnight(now));
  const to = Math.min(r.to ?? Infinity, now);
  const hourly = (r.to ?? addDays(midnight(now), 1)) - from <= 2 * DAY;
  const zero = (): UsageCounts => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, requests: 0, unallocated: 0 });

  if (hourly) {
    const slots = new Map<number, Column>();
    const startHour = localFloorHour(from);
    const endHour = r.to ?? addDays(midnight(now), 1);
    for (let t = startHour; t < endHour; t += HOUR) {
      slots.set(t, { t, day: dateInput(t), c: zero(), costUsd: 0, sessions: 0 });
    }
    for (const h of r.hours) {
      let col = slots.get(h.t) ?? slots.get(localFloorHour(h.t));
      if (!col && h.t >= startHour - HOUR && h.t < endHour + HOUR) {
        const key = localFloorHour(h.t);
        col = slots.get(key);
        if (!col) {
          col = { t: key, day: dateInput(key), c: zero(), costUsd: 0, sessions: 0 };
          slots.set(key, col);
        }
      }
      if (!col) continue;
      for (const k of ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning', 'requests', 'unallocated'] as NumericCountKey[]) {
        col.c[k] = (col.c[k] ?? 0) + countVal(h, k);
      }
      if (h.costUsd) col.costUsd += h.costUsd;
      col.sessions += h.requests;
    }
    return { cols: [...slots.values()].sort((a, b) => a.t - b.t), hourly: true };
  }

  // Daily series: prefer server timezone-aligned `r.daily` when available, filling empty calendar days across [from, to]
  const byDay = new Map<string, UsageDailyPoint>();
  for (const d of r.daily ?? []) byDay.set(d.day, d);

  const slots = new Map<string, Column>();
  const spanDays = Math.max(1, Math.round((to - midnight(from)) / DAY));
  if (spanDays <= 400) {
    for (let t = midnight(from); t < to; t = addDays(t, 1)) {
      const ds = dateInput(t);
      const dp = byDay.get(ds);
      slots.set(ds, {
        t,
        day: ds,
        c: dp ? {
          input: dp.input, output: dp.output, cacheRead: dp.cacheRead, cacheWrite: dp.cacheWrite,
          reasoning: dp.reasoning, requests: dp.requests, unallocated: dp.unallocated ?? 0,
        } : zero(),
        costUsd: dp?.costUsd ?? 0,
        sessions: dp?.sessions ?? 0,
      });
    }
    // Fallback if server didn't attach `daily` (legacy unit/mock responses)
    if (!r.daily) {
      for (const h of r.hours) {
        const ds = dateInput(midnight(h.t));
        const col = slots.get(ds);
        if (!col) continue;
        for (const k of ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning', 'requests', 'unallocated'] as NumericCountKey[]) {
          col.c[k] = (col.c[k] ?? 0) + countVal(h, k);
        }
        if (h.costUsd) col.costUsd += h.costUsd;
      }
    }
    return { cols: [...slots.values()], hourly: false };
  }

  // Multi-year span (>400 days): emit active daily points from server directly
  const cols: Column[] = (r.daily ?? []).map((dp) => ({
    t: dp.t,
    day: dp.day,
    c: {
      input: dp.input, output: dp.output, cacheRead: dp.cacheRead, cacheWrite: dp.cacheWrite,
      reasoning: dp.reasoning, requests: dp.requests, unallocated: dp.unallocated ?? 0,
    },
    costUsd: dp.costUsd ?? 0,
    sessions: dp.sessions,
  }));
  return { cols, hourly: false };
}

function niceMax(v: number): number {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

const segPath = (x: number, y: number, w: number, h: number, r: number) => {
  r = Math.min(r, h, w / 2);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
};

function Trend({
  report,
  metric,
  onSelectDay,
}: {
  report: UsageReport;
  metric: TrendMetric;
  onSelectDay(day: string, el: HTMLElement | null): void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(640);
  const [hover, setHover] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth || 640));
    ro.observe(el);
    setWidth(el.clientWidth || 640);
    return () => ro.disconnect();
  }, []);

  const { cols, hourly } = useMemo(() => buildTrendColumns(report), [report]);
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  const H = Math.round(13.5 * rem);
  const m = { l: Math.round(3.2 * rem), r: 8, t: 10, b: Math.round(1.5 * rem) };
  const pw = Math.max(1, width - m.l - m.r);
  const ph = H - m.t - m.b;

  const colValue = (c: Column) =>
    metric === 'cost' ? c.costUsd : metric === 'sessions' ? c.sessions : usageTotal(c.c);
  const max = niceMax(Math.max(0, ...cols.map(colValue)));
  const band = pw / Math.max(1, cols.length);
  const bw = Math.max(2, Math.min(24, band * 0.66));
  const y = (v: number) => m.t + ph - (v / max) * ph;
  const every = Math.max(1, Math.ceil(cols.length / Math.max(2, Math.floor(pw / (4 * rem)))));
  const xLabel = (c: Column) => (hourly ? `${new Date(c.t).getHours()}时` : (c.day ? shortDayStr(c.day) : shortDay(c.t)));
  const fmtTick = (v: number) => (metric === 'cost' ? formatUsd(v) : metric === 'sessions' ? full(v) : fmt(v));
  const hc = hover !== null ? cols[hover] : undefined;

  return (
    <div className="trend" ref={box} data-testid="usage-trend" onPointerLeave={() => setHover(null)}>
      <svg width={width} height={H} role="img" aria-label={`按${hourly ? '小时' : '天'}的用量趋势图`}>
        {[0, 0.5, 1].map((f) => (
          <g key={f}>
            <line x1={m.l} x2={width - m.r} y1={y(max * f)} y2={y(max * f)} className={f === 0 ? 'axis' : 'grid'} />
            <text x={m.l - 6} y={y(max * f)} dy="0.32em" textAnchor="end" className="tick">{fmtTick(max * f)}</text>
          </g>
        ))}
        {cols.map((col, i) => {
          const cx = m.l + band * i + band / 2;
          const x = cx - bw / 2;
          const clickable = Boolean(col.day);
          if (metric === 'tokens') {
            let acc = 0;
            const segs = SERIES.map((s) => ({ s, v: countVal(col.c, s.key) })).filter((item) => item.v > 0);
            return (
              <g key={`${col.t}-${i}`}>
                {hover === i && <rect x={m.l + band * i} y={m.t} width={band} height={ph} className="hover-band" />}
                {segs.map(({ s, v }, j) => {
                  const y0 = y(acc);
                  acc += v;
                  const y1 = y(acc);
                  const gap = j > 0 ? 1.5 : 0;
                  const h = Math.max(0, y0 - y1 - gap);
                  if (h <= 0) return null;
                  return j === segs.length - 1
                    ? <path key={s.key} d={segPath(x, y1, bw, h, 3.5)} fill={s.color} />
                    : <rect key={s.key} x={x} y={y1} width={bw} height={h} fill={s.color} />;
                })}
                {i % every === 0 && <text x={cx} y={H - 6} textAnchor="middle" className="tick">{xLabel(col)}</text>}
                <rect
                  className="trend-hit-rect"
                  x={m.l + band * i}
                  y={m.t}
                  width={band}
                  height={ph}
                  fill="transparent"
                  tabIndex={clickable ? 0 : undefined}
                  role={clickable ? 'button' : undefined}
                  aria-label={clickable ? `${col.day}：${full(usageTotal(col.c))} Token，回车下钻` : undefined}
                  style={{ cursor: clickable ? 'pointer' : undefined }}
                  onPointerEnter={() => setHover(i)}
                  onFocus={() => setHover(i)}
                  onClick={(e) => { if (col.day) onSelectDay(col.day, e.currentTarget as unknown as HTMLElement); }}
                  onKeyDown={(e) => {
                    if (col.day && (e.key === 'Enter' || e.key === ' ')) {
                      e.preventDefault();
                      onSelectDay(col.day, e.currentTarget as unknown as HTMLElement);
                    }
                  }}
                />
              </g>
            );
          }

          const val = colValue(col);
          const barY = y(val);
          const barH = Math.max(0, m.t + ph - barY);
          const barColor = metric === 'cost' ? '#78b3ff' : '#38bdf8';
          return (
            <g key={`${col.t}-${i}`}>
              {hover === i && <rect x={m.l + band * i} y={m.t} width={band} height={ph} className="hover-band" />}
              {barH > 0 && <path d={segPath(x, barY, bw, barH, 3.5)} fill={barColor} opacity={0.88} />}
              {i % every === 0 && <text x={cx} y={H - 6} textAnchor="middle" className="tick">{xLabel(col)}</text>}
              <rect
                className="trend-hit-rect"
                x={m.l + band * i}
                y={m.t}
                width={band}
                height={ph}
                fill="transparent"
                tabIndex={clickable ? 0 : undefined}
                role={clickable ? 'button' : undefined}
                aria-label={clickable ? `${col.day}：${fmtTick(val)}，回车下钻` : undefined}
                style={{ cursor: clickable ? 'pointer' : undefined }}
                onPointerEnter={() => setHover(i)}
                onFocus={() => setHover(i)}
                onClick={(e) => { if (col.day) onSelectDay(col.day, e.currentTarget as unknown as HTMLElement); }}
                onKeyDown={(e) => {
                  if (col.day && (e.key === 'Enter' || e.key === ' ')) {
                    e.preventDefault();
                    onSelectDay(col.day, e.currentTarget as unknown as HTMLElement);
                  }
                }}
              />
            </g>
          );
        })}
      </svg>
      {hc && (
        <div
          className="tooltip"
          data-testid="trend-tooltip"
          style={m.l + band * (hover! + 1) + 13 * rem <= width ? { left: m.l + band * (hover! + 1) + 8, top: 0 } : { right: width - (m.l + band * hover!) + 8, top: 0 }}
        >
          <div className="tt-head">
            {hourly
              ? `${shortDay(hc.t)} ${new Date(hc.t).getHours()}:00–${new Date(hc.t).getHours() + 1}:00`
              : (hc.day ?? new Date(hc.t).toLocaleDateString('zh-CN'))}
          </div>
          <div className="tt-row tt-total"><strong>{full(usageTotal(hc.c))}</strong><span>合计 Token</span></div>
          {hc.costUsd > 0 && (
            <div className="tt-row"><strong>{formatUsd(hc.costUsd)}</strong><span>API 估算</span></div>
          )}
          {hc.sessions > 0 && (
            <div className="tt-row"><strong>{full(hc.sessions)}</strong><span>{hourly ? '模型响应' : '活跃会话'}</span></div>
          )}
          {[...SERIES].reverse().map((s) => {
            const v = countVal(hc.c, s.key);
            if (s.key === 'unallocated' && v <= 0) return null;
            return (
              <div key={s.key} className="tt-row">
                <span className="tt-key" style={{ background: s.color }} /><strong>{full(v)}</strong><span>{s.label}</span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ---- Right-Column Compact Visual Ranking List ----

function VisualRankingList({
  rows,
  dim,
  sum,
  projects,
  onSelectTask,
  onFilterPick,
}: {
  rows: UsageRow[];
  dim: RankDim;
  sum: number;
  projects: readonly Project[];
  onSelectTask?(taskId: string): void;
  onFilterPick(key: string): void;
}) {
  const privacy = usePrivacyState();
  const projectsById = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);
  const top = rows.slice(0, 7);
  if (!top.length) return <div className="stats-empty">暂无排行数据。</div>;
  const maxTot = Math.max(1, usageTotal(top[0]));

  return (
    <div className="rank-list" data-testid="usage-ranking">
      {top.map((r) => {
        const t = usageTotal(r);
        const barPct = Math.max(2, (t / maxTot) * 100);
        const share = sum > 0 ? t / sum : 0;
        const proj = dim === 'byProject' ? projectsById.get(r.key) : undefined;
        const pAttr = dim === 'byProject'
          ? projectPrivacyAttr(proj)
          : dim === 'byTask'
            ? ''
            : undefined;
        const hideTitle = dim === 'byProject'
          ? shouldMaskProject(privacy, proj)
          : dim === 'byTask'
            ? privacy.full
            : false;
        const isTask = dim === 'byTask' && Boolean(r.key) && Boolean(onSelectTask);
        const canClick = isTask || dim === 'byAgent' || dim === 'byProject' || dim === 'byAccount';
        return (
          <button
            key={r.key || '(none)'}
            type="button"
            className={`rank-item ${canClick ? 'is-clickable' : ''}`}
            disabled={!canClick}
            title={hideTitle ? undefined : `${r.label} · ${full(t)} Token`}
            onClick={() => {
              if (isTask) onSelectTask!(r.key);
              else if (canClick) onFilterPick(r.key);
            }}
          >
            <div className="rank-top">
              <span className="rank-name-wrap">
                {dim === 'byAgent' && <AgentIcon agent={r.key as AgentKind} />}
                {dim !== 'byAgent' && r.agents?.slice(0, 2).map((a) => <AgentIcon key={a} agent={a as AgentKind} />)}
                <span className="rank-name" data-private={pAttr}>
                  {dim === 'byAgent' ? agentLabel(r.key) : r.label}
                </span>
              </span>
              <span className="rank-metrics">
                <strong className="rank-tok">{fmt(t)}</strong>
                {r.costUsd !== null && r.costUsd !== undefined && (
                  <span className="rank-cost">{formatUsd(r.costUsd)}</span>
                )}
                <span className="rank-share">{pct(share)}</span>
                {isTask && <span className="row-drill-hint" aria-hidden="true">›</span>}
              </span>
            </div>
            <div className="rank-bar-track" aria-hidden="true">
              <div className="rank-bar-fill" style={{ width: `${barPct}%` }} />
            </div>
          </button>
        );
      })}
    </div>
  );
}

// ---- Bottom-Left Token Composition Stacked Bar ----

function TokenCompositionBar({ total }: { total: UsageCounts }) {
  const sum = usageTotal(total);
  const segs = SERIES.map((s) => ({
    ...s,
    v: countVal(total, s.key),
    ratio: sum > 0 ? countVal(total, s.key) / sum : 0,
  })).filter((s) => s.key !== 'unallocated' || s.v > 0);

  return (
    <div className="comp-wrap">
      <div className="comp-bar" aria-label="Token 构成比例条">
        {segs.map((s) =>
          s.ratio > 0 ? (
            <div
              key={s.key}
              className="comp-seg"
              style={{ width: `${Math.max(s.ratio * 100, 0.8)}%`, background: s.color }}
              title={`${s.label}：${full(s.v)}（${pct(s.ratio)}）`}
            />
          ) : null,
        )}
      </div>
      <div className="comp-list">
        {segs.map((s) => (
          <div key={s.key} className="comp-row" title={full(s.v)}>
            <span className="comp-key">
              <span className="swatch" style={{ background: s.color }} />
              {s.label}
            </span>
            <span className="comp-val">{fmt(s.v)}</span>
            <span className="comp-pct">{pct(s.ratio)}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

// ---- Day Drill-down Slide-over Drawer ----

function DayDrilldownDrawer({
  day,
  tz,
  scope,
  agent,
  project,
  account,
  projects,
  onClose,
  onSelectTask,
}: {
  day: string;
  tz: string;
  scope: UsageScope;
  agent: string;
  project: string;
  account: string;
  projects: readonly Project[];
  onClose(): void;
  onSelectTask(taskId: string): void;
}) {
  const privacy = usePrivacyState();
  const drawerRef = useRef<HTMLElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const projectsById = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);
  const [data, setData] = useState<UsageDayResponse | null>(null);
  const [sessions, setSessions] = useState<UsageDayResponse['sessions']>([]);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');

  // Auto-focus close button on open and trap Tab within drawer
  useEffect(() => {
    closeBtnRef.current?.focus();
  }, [day]);

  const handleDrawerKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    if (e.key !== 'Tab' || !drawerRef.current) return;
    const focusables = [...drawerRef.current.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [tabindex="0"], a[href], input:not([disabled])',
    )];
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  useEffect(() => {
    setPage(1);
    setSessions([]);
  }, [day, tz, scope, agent, project, account]);

  useEffect(() => {
    const ac = new AbortController();
    setLoading(true);
    const q = new URLSearchParams({ day, tz, scope, page: String(page), pageSize: '25' });
    if (agent) q.set('agent', agent);
    if (project) q.set('project', project);
    if (account) q.set('account', account);
    fetch(`/api/usage/day?${q}`, { signal: ac.signal })
      .then(async (res) => {
        const body = await res.json();
        if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
        return body as UsageDayResponse;
      })
      .then((res) => {
        if (ac.signal.aborted) return;
        setData(res);
        setSessions((prev) => (page === 1 ? res.sessions : [...prev, ...res.sessions]));
        setErr('');
      })
      .catch((e: Error) => {
        if (!ac.signal.aborted && e.name !== 'AbortError') setErr(e.message);
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false);
      });
    return () => ac.abort();
  }, [day, tz, scope, agent, project, account, page]);

  const maxHourTok = Math.max(1, ...(data?.hours ?? []).map((h) => usageTotal(h)));

  return (
    <div className="day-drawer-backdrop" data-testid="day-drilldown-drawer" onClick={onClose}>
      <aside
        ref={drawerRef}
        className="day-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={`${day} 用量明细`}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleDrawerKeyDown}
      >
        <div className="day-drawer-head">
          <div>
            <div className="day-drawer-title">{day} 用量下钻</div>
            <div className="day-drawer-sub">
              {data ? `${fmt(usageTotal(data.total))} Token · ${formatUsd(data.costUsd)} · ${data.sessionCount} 场会话` : '读取中…'}
            </div>
          </div>
          <button ref={closeBtnRef} type="button" className="icon-btn day-drawer-close" aria-label="关闭（Esc）" onClick={onClose}>×</button>
        </div>

        {err && <div className="form-error">{err}</div>}

        {data && (
          <div className="day-drawer-hours" aria-label="24 小时分布">
            <div className="day-hours-label">24 小时分布</div>
            <svg viewBox="0 0 288 46" className="day-hours-svg">
              {data.hours.map((h) => {
                const tok = usageTotal(h);
                const bh = tok > 0 ? Math.max(2, (tok / maxHourTok) * 32) : 1;
                return (
                  <g key={h.hour}>
                    <rect
                      x={h.hour * 12 + 1}
                      y={34 - bh}
                      width={9}
                      height={bh}
                      rx={1.5}
                      fill={tok > 0 ? '#5694D8' : 'rgba(255,255,255,0.06)'}
                    >
                      <title>{`${h.hour}:00 · ${full(tok)} Token`}</title>
                    </rect>
                    {h.hour % 6 === 0 && (
                      <text x={h.hour * 12 + 5} y={44} textAnchor="middle" className="day-hour-tick">{h.hour}</text>
                    )}
                  </g>
                );
              })}
            </svg>
          </div>
        )}

        <div className="day-drawer-list">
          {sessions.map((s) => {
            const proj = projectsById.get(s.projectKey);
            // Missing or deleted historical projects default to 'project' privacy (blurred in both modes).
            const pAttr = projectPrivacyAttr(proj);
            // Every session title (including Codex T3 archived titles under source === 'partial') blurs in full privacy mode!
            const titleAttr = '';
            const clickable = Boolean(s.taskId);
            const srcBadge =
              s.source === 'shoal'
                ? 'Shoal'
                : s.source === 'shoal_backfill'
                  ? 'Shoal 补录'
                  : s.source === 'partial'
                    ? '早期聚合'
                    : '外部 CLI';
            return (
              <div
                key={s.sessionId}
                className={`day-sess-row ${clickable ? 'is-clickable' : ''}`}
                role={clickable ? 'button' : undefined}
                tabIndex={clickable ? 0 : undefined}
                onClick={clickable ? () => onSelectTask(s.taskId!) : undefined}
                onKeyDown={clickable ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelectTask(s.taskId!); } } : undefined}
              >
                <div className="day-sess-top">
                  <span className="day-sess-title-wrap">
                    <AgentIcon agent={s.agent} />
                    <span className="day-sess-title" data-private={titleAttr}>{s.title}</span>
                  </span>
                  <strong className="day-sess-tok">{fmt(usageTotal(s))}</strong>
                </div>
                <div className="day-sess-meta">
                  <span className={`day-src-badge is-${s.source}`}>
                    {srcBadge}
                  </span>
                  <span className="day-sess-proj" data-private={pAttr}>{s.projectLabel}</span>
                  {s.models[0] && <span className="day-sess-model">{s.models[0]}</span>}
                  {s.costUsd !== null && <span className="day-sess-cost">{formatUsd(s.costUsd)}</span>}
                  {clickable && <span className="day-sess-jump">诊断 ›</span>}
                </div>
              </div>
            );
          })}
          {!loading && sessions.length === 0 && <div className="stats-empty">当日无会话记录。</div>}
          {data?.hasMore && (
            <button type="button" className="ghost day-load-more" disabled={loading} onClick={() => setPage((p) => p + 1)}>
              {loading ? '加载中…' : '加载更多会话'}
            </button>
          )}
        </div>
      </aside>
    </div>
  );
}

// ---- Complete Multi-Column Breakdown Table (100% E2E compatible) ----

function UsageTable({
  rows,
  group,
  sum,
  projects,
  onSelectTask,
}: {
  rows: UsageRow[];
  group: Group;
  sum: number;
  projects: readonly Project[];
  onSelectTask?: (taskId: string) => void;
}) {
  const privacy = usePrivacyState();
  const projectsById = new Map(projects.map((p) => [p.id, p]));
  const projectForRow = (r: UsageRow): Project | undefined => {
    if (group === 'byProject') return projectsById.get(r.key);
    if (r.projectId) return projectsById.get(r.projectId);
    if (!r.project) return undefined;
    const matches = projects.filter((p) => p.name === r.project);
    return matches.length > 0 && matches.every((p) => p.privacyPublic) ? matches[0] : undefined;
  };
  return (
    <div className="table-wrap">
      <table className="usage-table" data-testid="usage-table">
        <thead>
          <tr>
            <th className="name">{GROUPS.find(([g]) => g === group)![1]}</th>
            <th>总量</th><th className="share">占比</th><th>API 估算</th><th>输入</th><th>输出</th><th>缓存读取</th><th>缓存写入</th><th>命中率</th><th>请求</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const t = usageTotal(r);
            const share = sum ? t / sum : 0;
            const clickable = group === 'byTask' && Boolean(r.key) && Boolean(onSelectTask);
            const rowProject = group === 'byProject' || group === 'byTask' ? projectForRow(r) : undefined;
            const labelPrivate = group === 'byProject'
              ? projectPrivacyAttr(rowProject)
              : group === 'byTask'
                ? ''
                : undefined;
            const hideLabelTitle = group === 'byProject'
              ? shouldMaskProject(privacy, rowProject)
              : group === 'byTask'
                ? privacy.full
                : false;
            const subPrivate = r.project ? projectPrivacyAttr(rowProject) : undefined;
            return (
              <tr
                key={r.key || '(none)'}
                data-testid="usage-row"
                data-key={r.key}
                className={clickable ? 'clickable-task' : undefined}
                tabIndex={clickable ? 0 : undefined}
                role={clickable ? 'button' : undefined}
                aria-label={clickable ? (privacy.full ? '查看任务明细' : `查看任务明细：${r.label}`) : undefined}
                onClick={clickable ? () => onSelectTask!(r.key) : undefined}
                onKeyDown={clickable ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelectTask!(r.key); } } : undefined}
              >
                <td className="name">
                  <span className="row-name">
                    {r.agents?.map((a) => <AgentIcon key={a} agent={a as AgentKind} />)}
                    {group === 'byAgent' && <AgentIcon agent={r.key as AgentKind} />}
                    <span className="row-label" data-private={labelPrivate} title={hideLabelTitle ? undefined : r.label}>{group === 'byAgent' ? agentLabel(r.key) : r.label}</span>
                    {r.deleted && r.key && <span className="row-tag">已删除</span>}
                    {r.sourceKind === 'external' && group === 'byProject' && <span className="row-tag">外部</span>}
                    {clickable && <span className="row-drill-hint" aria-hidden="true">明细 ›</span>}
                  </span>
                  {(r.project || r.vendor) && <span className="row-sub" data-private={subPrivate}>{r.project || r.vendor}</span>}
                </td>
                <td title={full(t)}><strong>{fmt(t)}</strong></td>
                <td className="share">
                  <span className="share-cell">
                    <span className="share-bar"><span style={{ width: `${Math.max(share * 100, 0.5)}%` }} /></span>
                    <span className="share-num">{pct(share)}</span>
                  </span>
                </td>
                <td className="cost-col">{formatUsd(r.costUsd)}</td>
                <td title={full(r.input)}>{fmt(r.input)}</td>
                <td title={full(r.output)}>{fmt(r.output)}</td>
                <td title={full(r.cacheRead)}>{fmt(r.cacheRead)}</td>
                <td title={full(r.cacheWrite)}>{fmt(r.cacheWrite)}</td>
                <td>{pct(hitRate(r))}</td>
                <td>{full(r.requests)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
