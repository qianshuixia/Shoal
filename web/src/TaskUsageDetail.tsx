import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AgentKind,
  CliToolInfo,
  TaskUsageAnomaly,
  TaskUsageContentBlock,
  TaskUsageContentResponse,
  TaskUsageDetail as TaskUsageDetailData,
  TaskUsageStep,
  TaskUsageSystemAsset,
  TokenEstimateAccuracy,
  UsageCounts,
} from '../../shared/protocol.ts';
import { agentLabel, DELEGATION_MODE_LABEL, usageCacheHitRate, usageTotal } from '../../shared/protocol.ts';
import { AgentIcon } from './agentIcons.tsx';
import { usePrivacyState } from './privacy.ts';
import { fmtPct, fmtTokens } from './util.ts';

type StepFilter = 'all' | 'anomaly' | 'user' | 'tool' | 'thinking' | 'error';
type StepSort = 'time' | 'total' | 'uncached' | 'output';
type InsightTab = 'breakdown' | 'tools' | 'tracks';
type ChartMode = 'all' | 'delta';

const PAGE_SIZE = 60;

const full = (n: number) => Math.round(n).toLocaleString('en-US');
const fmt = fmtTokens;
const pct = fmtPct;

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m${s}s`;
}

function fmtClock(at: number): string {
  if (!Number.isFinite(at)) return '';
  return new Date(at).toLocaleTimeString('zh-CN', { hour12: false });
}

function fmtDateTime(at: number | null): string {
  if (at === null || !Number.isFinite(at)) return '—';
  const d = new Date(at);
  return `${d.getMonth() + 1}/${d.getDate()} ${d.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })}`;
}

function accuracyTag(acc: TokenEstimateAccuracy): { text: string; cls: string } {
  if (acc === 'exact') return { text: '精确', cls: 'acc-exact' };
  if (acc === 'inferred') return { text: '反推', cls: 'acc-inferred' };
  return { text: '估算', cls: 'acc-est' };
}

function severityLabel(sev: TaskUsageAnomaly['severity']): string {
  if (sev === 'high') return '高危异常';
  if (sev === 'warn') return '需关注';
  return '优化提示';
}

function sumCounts(steps: readonly TaskUsageStep[]): UsageCounts {
  const c: UsageCounts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, requests: 0 };
  for (const s of steps) {
    c.input += s.counts.input;
    c.output += s.counts.output;
    c.cacheRead += s.counts.cacheRead;
    c.cacheWrite += s.counts.cacheWrite;
    c.reasoning += s.counts.reasoning;
    c.requests += s.counts.requests;
  }
  return c;
}

function buildDiagnosticBundle(d: TaskUsageDetailData, anomalies: readonly TaskUsageAnomaly[]): string {
  const tot = usageTotal(d.total);
  const hit = usageCacheHitRate(d.total);
  const dedup = d.deduplicatedImpact;
  const lines: string[] = [
    `# Shoal 上下文诊断包（检测器 v${d.detectorVersion ?? 1}）`,
    '',
    `- 任务：${d.title}（ID: \`${d.taskId.slice(0, 8)}\`）`,
    `- 项目：${d.project || '未知项目'} · CLI：${d.agents.map(a => agentLabel(a, undefined)).join(' / ')} · 模型：${d.models.join(' / ') || '未知'}`,
    `- 用量：总计 ${fmt(tot)}（${d.total.requests} 请求 · 未缓存 ${fmt(d.total.input)} · 缓存写入 ${fmt(d.total.cacheWrite)} · 缓存读取 ${fmt(d.total.cacheRead)} · 输出 ${fmt(d.total.output)} · 命中率 ${hit !== null ? pct(hit) : '—'}）`,
    `- 峰值上下文：${fmt(d.peakContextTokens)} / ${fmt(d.contextWindowSize)}（${d.contextWindowSize > 0 ? Math.round((d.peakContextTokens / d.contextWindowSize) * 100) : 0}%）`,
    ...(dedup && dedup.weightedTokens > 0
      ? [`- 去重异常影响（加权等效）：${fmt(dedup.weightedTokens)}（未缓存 ${fmt(dedup.uncachedInput)} · 缓存写 ${fmt(dedup.cacheWrite)} · 输出 ${fmt(dedup.output)} · 缓存读 ${fmt(dedup.cacheRead)}）`]
      : []),
    '',
    `## 命中异常（${anomalies.length} 项）`,
  ];
  if (anomalies.length === 0) {
    lines.push('- 未发现明显异常。');
  } else {
    const stepById = new Map(d.steps.map(s => [s.id, s]));
    for (const a of anomalies) {
      const bd = a.impactBreakdown;
      const weightStr = bd
        ? `加权等效 ~${fmt(bd.weightedTokens)}（未缓存 ${fmt(bd.uncachedInput)} / 写 ${fmt(bd.cacheWrite)} / 出 ${fmt(bd.output)} / 读 ${fmt(bd.cacheRead)}）`
        : (a.impactTokens ? `影响 ~${fmt(a.impactTokens)}` : '');
      const seqs = a.stepIds.slice(0, 6).map(id => stepById.get(id)?.seq).filter((n): n is number => !!n).map(n => `#${n}`).join(', ');
      lines.push(`- **[${severityLabel(a.severity)}]** ${a.title}${a.signature ? ` (\`${a.signature}\`)` : ''}${weightStr ? ` · ${weightStr}` : ''}`);
      lines.push(`  - 现象：${a.summary}`);
      lines.push(`  - 建议：${a.suggestion}`);
      if (seqs) lines.push(`  - 关键步骤：${seqs}`);
    }
  }
  const topTools = d.toolStats.slice(0, 6);
  if (topTools.length > 0) {
    lines.push('', '## Top 工具消耗（按放大影响排序）');
    for (const t of topTools) {
      lines.push(`- \`${t.name}\`：调用 ${t.calls} 次（报错 ${t.errors} 次）· 原始返回 ${fmt(t.resultTokens)} · 携带放大 ${fmt(t.amplifiedTokens)}`);
    }
  }
  return lines.join('\n');
}

export function TaskUsageDetail({
  taskId,
  rangeFrom,
  rangeTo,
  rangeLabel,
  cliTools,
  onBack,
  onSelectTask,
  onOpenInWorkbench,
  onRelayTask,
}: {
  taskId: string;
  rangeFrom: number | null;
  rangeTo: number | null;
  rangeLabel: string;
  cliTools?: CliToolInfo[];
  onBack(): void;
  onSelectTask(nextTaskId: string): void;
  onOpenInWorkbench?(sessionId: string): void;
  onRelayTask?(taskId: string): Promise<void>;
}) {
  const privacy = usePrivacyState().full;
  const hasRange = rangeFrom !== null || rangeTo !== null;
  const [scope, setScope] = useState<'all' | 'range'>('all');
  const [detail, setDetail] = useState<TaskUsageDetailData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  // Interactive drill-down filters
  const [trackId, setTrackId] = useState<string>('all');
  const [insightTab, setInsightTab] = useState<InsightTab>('breakdown');
  const [chartMode, setChartMode] = useState<ChartMode>('all');
  const [stepFilter, setStepFilter] = useState<StepFilter>('all');
  const [stepSort, setStepSort] = useState<StepSort>('time');
  const [query, setQuery] = useState('');
  const [showSystem, setShowSystem] = useState(false);
  const [selectedSysTrack, setSelectedSysTrack] = useState<string>('');
  const [expandedSteps, setExpandedSteps] = useState<Set<string>>(() => new Set());
  const [page, setPage] = useState(0);
  const [flashStepId, setFlashStepId] = useState<string | null>(null);
  const [loadedContent, setLoadedContent] = useState<Record<string, TaskUsageContentResponse>>({});
  const [loadingRefs, setLoadingRefs] = useState<Set<string>>(() => new Set());
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const fetchEpochRef = useRef(0);

  const effectiveFrom = scope === 'range' ? rangeFrom : null;
  const effectiveTo = scope === 'range' ? rangeTo : null;
  const scopeKey = `${taskId}|${effectiveFrom ?? ''}|${effectiveTo ?? ''}`;
  const contentKey = useCallback((ref: string) => `${scopeKey}|${ref}`, [scopeKey]);

  // Reset UI filters whenever switching to another task
  useEffect(() => {
    setTrackId('all');
    setStepFilter('all');
    setStepSort('time');
    setQuery('');
    setShowSystem(false);
    setExpandedSteps(new Set());
    setPage(0);
    setLoadedContent({});
    setLoadingRefs(new Set());
    setFlashStepId(null);
  }, [taskId]);

  // Bump epoch & clear in-flight indicators whenever task or time range changes so stale lazy reads never bleed in.
  useEffect(() => {
    fetchEpochRef.current += 1;
    setLoadingRefs(new Set());
    setPage(0);
  }, [scopeKey]);

  useEffect(() => {
    const q = new URLSearchParams();
    if (effectiveFrom !== null) q.set('from', String(effectiveFrom));
    if (effectiveTo !== null) q.set('to', String(effectiveTo));
    const qs = q.toString();
    let stale = false;
    setLoading(true);
    fetch(`/api/usage/tasks/${encodeURIComponent(taskId)}${qs ? `?${qs}` : ''}`)
      .then(async (res) => {
        const body = await res.json();
        if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
        return body as TaskUsageDetailData;
      })
      .then((d) => {
        if (stale) return;
        setDetail(d);
        setError('');
        if (d.systemAssets.length > 0) {
          setSelectedSysTrack((prev) => (d.systemAssets.some(a => a.trackId === prev) ? prev : d.systemAssets[0].trackId));
        }
      })
      .catch((e: Error) => {
        if (!stale) setError(`读取任务明细失败：${e.message}`);
      })
      .finally(() => {
        if (!stale) setLoading(false);
      });
    return () => { stale = true; };
  }, [taskId, effectiveFrom, effectiveTo]);

  // Escape returns to list (unless search input is focused and has text)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (document.activeElement === searchRef.current && query) {
        setQuery('');
        return;
      }
      onBack();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onBack, query]);

  const copyText = useCallback((id: string, text: string) => {
    navigator.clipboard?.writeText(text).then(() => {
      setCopiedId(id);
      setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1400);
    }).catch(() => { /* clipboard unavailable */ });
  }, []);

  const fetchFullContent = useCallback(async (ref: string, offset = 0) => {
    const key = contentKey(ref);
    const existing = loadedContent[key];
    if (offset === 0 && existing) return;
    if (loadingRefs.has(key)) return;
    const epoch = fetchEpochRef.current;
    setLoadingRefs((s) => new Set(s).add(key));
    try {
      const q = new URLSearchParams({ ref, offset: String(offset) });
      if (effectiveFrom !== null) q.set('from', String(effectiveFrom));
      if (effectiveTo !== null) q.set('to', String(effectiveTo));
      const res = await fetch(`/api/usage/tasks/${encodeURIComponent(taskId)}/content?${q}`);
      if (!res.ok || fetchEpochRef.current !== epoch) return;
      const body = (await res.json()) as TaskUsageContentResponse;
      if (fetchEpochRef.current !== epoch) return;
      setLoadedContent((m) => {
        const prev = m[key];
        if (offset > 0 && prev && prev.nextOffset === offset) {
          return {
            ...m,
            [key]: {
              ...body,
              text: prev.text + body.text,
              offset: 0,
            },
          };
        }
        return { ...m, [key]: body };
      });
    } finally {
      if (fetchEpochRef.current === epoch) {
        setLoadingRefs((s) => {
          const next = new Set(s);
          next.delete(key);
          return next;
        });
      }
    }
  }, [contentKey, effectiveFrom, effectiveTo, loadedContent, loadingRefs, taskId]);

  const anomalyById = useMemo(() => {
    const m = new Map<string, TaskUsageAnomaly>();
    if (!detail) return m;
    for (const a of detail.anomalies) m.set(a.id, a);
    return m;
  }, [detail]);

  const stepSeqById = useMemo(() => {
    const m = new Map<string, number>();
    if (!detail) return m;
    for (const s of detail.steps) m.set(s.id, s.seq);
    return m;
  }, [detail]);

  // Track-scoped steps for charts & metrics
  const trackSteps = useMemo(() => {
    if (!detail) return [];
    if (trackId === 'all') return detail.steps;
    return detail.steps.filter((s) => s.trackId === trackId);
  }, [detail, trackId]);

  const activeBreakdown = useMemo(() => {
    if (!detail) return [];
    if (trackId === 'all') return detail.breakdown;
    const sa = detail.systemAssets.find((a) => a.trackId === trackId);
    let userT = 0;
    let toolResT = 0;
    let devT = sa?.developerTokens ?? 0;
    let reasT = 0;
    let tcOutT = 0;
    let asOutT = 0;
    let allExact = true;
    for (const s of trackSteps) {
      for (const inp of s.inputs) {
        if (inp.kind === 'user') userT += inp.estimatedTokens;
        else if (inp.kind === 'tool_result') toolResT += inp.estimatedTokens;
        else if (inp.kind === 'developer' || inp.kind === 'attachment' || inp.kind === 'system_notice') devT += inp.estimatedTokens;
      }
      reasT += s.reasoningTokens;
      tcOutT += s.toolCallTokens;
      asOutT += s.assistantTextTokens;
      if (s.reasoningTokens > 0 && s.reasoningAccuracy !== 'exact') allExact = false;
    }
    const sysToolsT = (sa?.systemTokens ?? 0) + (sa?.toolsTokens ?? 0);
    const items: TaskUsageDetailData['breakdown'] = [];
    const ctxDenom = sysToolsT + toolResT + userT + devT;
    if (sysToolsT > 0) items.push({ key: 'system_tools', label: '系统提示词与工具定义', tokens: sysToolsT, accuracy: sa?.systemAccuracy ?? 'estimated', share: ctxDenom ? sysToolsT / ctxDenom : 0, side: 'context' });
    if (toolResT > 0) items.push({ key: 'tool_results', label: '工具返回结果', tokens: toolResT, accuracy: 'estimated', share: ctxDenom ? toolResT / ctxDenom : 0, side: 'context' });
    if (userT > 0) items.push({ key: 'user_prompt', label: '用户输入提示词', tokens: userT, accuracy: 'estimated', share: ctxDenom ? userT / ctxDenom : 0, side: 'context' });
    if (devT > 0) items.push({ key: 'developer_inject', label: '规则 / Hook / 系统注入', tokens: devT, accuracy: 'estimated', share: ctxDenom ? devT / ctxDenom : 0, side: 'context' });
    const outDenom = reasT + tcOutT + asOutT;
    if (reasT > 0) items.push({ key: 'reasoning', label: '模型推理 (Thinking)', tokens: reasT, accuracy: allExact ? 'exact' : 'estimated', share: outDenom ? reasT / outDenom : 0, side: 'output' });
    if (tcOutT > 0) items.push({ key: 'tool_calls_out', label: '工具调用入参生成', tokens: tcOutT, accuracy: 'estimated', share: outDenom ? tcOutT / outDenom : 0, side: 'output' });
    if (asOutT > 0) items.push({ key: 'assistant_text', label: '助手正文输出', tokens: asOutT, accuracy: 'estimated', share: outDenom ? asOutT / outDenom : 0, side: 'output' });
    return items;
  }, [detail, trackId, trackSteps]);

  const activeTotal = useMemo(() => {
    if (!detail) return null;
    if (trackId === 'all') return detail.total;
    return sumCounts(trackSteps);
  }, [detail, trackId, trackSteps]);

  const activePeakCtx = useMemo(() => {
    if (!detail) return { peak: 0, cw: 200_000 };
    if (trackId === 'all') return { peak: detail.peakContextTokens, cw: detail.contextWindowSize };
    const tr = detail.tracks.find((t) => t.id === trackId);
    return { peak: tr?.peakContextTokens ?? 0, cw: tr?.contextWindowSize ?? detail.contextWindowSize };
  }, [detail, trackId]);

  const visibleAnomalies = useMemo(() => {
    if (!detail) return [];
    if (trackId === 'all') return detail.anomalies;
    const stepSet = new Set(trackSteps.map((s) => s.id));
    return detail.anomalies.filter((a) => a.trackId === trackId || a.stepIds.some((id) => stepSet.has(id)));
  }, [detail, trackId, trackSteps]);

  const visibleToolStats = useMemo(() => {
    if (!detail) return [];
    if (trackId === 'all') return detail.toolStats;
    const map = new Map<string, { calls: number; errors: number; argChars: number; argTokens: number; resultChars: number; resultTokens: number; maxResultTokens: number; amplifiedTokens: number }>();
    for (const s of trackSteps) {
      for (const tr of s.tools) {
        let e = map.get(tr.name);
        if (!e) {
          e = { calls: 0, errors: 0, argChars: 0, argTokens: 0, resultChars: 0, resultTokens: 0, maxResultTokens: 0, amplifiedTokens: 0 };
          map.set(tr.name, e);
        }
        e.calls++;
        if (tr.status === 'error') e.errors++;
        e.argChars += tr.argChars;
        e.argTokens += tr.argTokens;
        e.resultChars += tr.resultChars;
        e.resultTokens += tr.resultTokens;
        if (tr.resultTokens > e.maxResultTokens) e.maxResultTokens = tr.resultTokens;
        e.amplifiedTokens += tr.amplifiedTokens;
      }
    }
    return [...map.entries()]
      .map(([name, e]) => ({ name, ...e, avgDeltaContextTokens: null }))
      .sort((a, b) => (b.amplifiedTokens - a.amplifiedTokens) || (b.resultTokens - a.resultTokens) || (b.calls - a.calls));
  }, [detail, trackId, trackSteps]);

  // Filtered & sorted steps for the timeline
  const filteredSteps = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = trackSteps.filter((s) => {
      if (stepFilter === 'anomaly' && s.anomalyIds.length === 0) return false;
      if (stepFilter === 'user' && !s.inputs.some((b) => b.kind === 'user')) return false;
      if (stepFilter === 'tool' && s.tools.length === 0 && !s.inputs.some((b) => b.kind === 'tool_result')) return false;
      if (stepFilter === 'thinking' && s.reasoningTokens <= 0 && !s.outputs.some((b) => b.kind === 'thinking')) return false;
      if (stepFilter === 'error' && !s.inputs.some((b) => b.status === 'error') && !s.tools.some((t) => t.status === 'error')) return false;
      if (!q) return true;
      if (s.model.toLowerCase().includes(q) || s.triggerSummary.toLowerCase().includes(q)) return true;
      if (s.tools.some((t) => t.name.toLowerCase().includes(q) || t.summary.toLowerCase().includes(q))) return true;
      if (s.inputs.some((b) => b.preview.toLowerCase().includes(q) || (b.toolName?.toLowerCase().includes(q) ?? false))) return true;
      if (s.outputs.some((b) => b.preview.toLowerCase().includes(q) || (b.toolName?.toLowerCase().includes(q) ?? false))) return true;
      return false;
    });
    if (stepSort === 'time') return list;
    return [...list].sort((a, b) => {
      if (stepSort === 'total') return usageTotal(b.counts) - usageTotal(a.counts);
      if (stepSort === 'uncached') return (b.counts.input + b.counts.cacheWrite) - (a.counts.input + a.counts.cacheWrite);
      return (b.counts.output + b.reasoningTokens) - (a.counts.output + a.reasoningTokens);
    });
  }, [trackSteps, stepFilter, query, stepSort]);

  const jumpToStep = useCallback((stepId: string) => {
    if (!detail) return;
    const target = detail.steps.find((s) => s.id === stepId);
    if (!target) return;
    const nextTrackId = trackId !== 'all' && target.trackId === trackId ? trackId : 'all';
    if (nextTrackId !== trackId) setTrackId(nextTrackId);
    if (stepFilter !== 'all') setStepFilter('all');
    if (query) setQuery('');
    if (stepSort !== 'time') setStepSort('time');
    const targetList = nextTrackId === 'all'
      ? detail.steps
      : detail.steps.filter((s) => s.trackId === nextTrackId);
    const idx = targetList.findIndex((s) => s.id === stepId);
    if (idx < 0) return;
    setPage(Math.floor(idx / PAGE_SIZE));
    setExpandedSteps((prev) => new Set(prev).add(stepId));
    setFlashStepId(stepId);
    requestAnimationFrame(() => {
      setTimeout(() => {
        const el = document.querySelector<HTMLElement>(`[data-step-id="${CSS.escape(stepId)}"]`);
        el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, 40);
    });
    setTimeout(() => setFlashStepId((cur) => (cur === stepId ? null : cur)), 2400);
  }, [detail, query, stepFilter, stepSort, trackId]);

  const toggleStep = useCallback((stepId: string) => {
    setExpandedSteps((prev) => {
      const next = new Set(prev);
      if (next.has(stepId)) next.delete(stepId);
      else next.add(stepId);
      return next;
    });
  }, []);

  const totalPages = Math.max(1, Math.ceil(filteredSteps.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const pageStart = safePage * PAGE_SIZE;
  const shownSteps = filteredSteps.slice(pageStart, pageStart + PAGE_SIZE);
  const anomalyStepsCount = useMemo(() => trackSteps.filter((s) => s.anomalyIds.length > 0).length, [trackSteps]);
  const errorStepsCount = useMemo(
    () => trackSteps.filter((s) => s.inputs.some((b) => b.status === 'error') || s.tools.some((t) => t.status === 'error')).length,
    [trackSteps],
  );
  const sum = activeTotal ? usageTotal(activeTotal) : 0;
  const stepReasoningSum = useMemo(() => trackSteps.reduce((acc, s) => acc + s.reasoningTokens, 0), [trackSteps]);
  const reasoningSum = activeTotal
    ? (trackId === 'all' ? Math.max(stepReasoningSum, activeTotal.reasoning) : stepReasoningSum)
    : stepReasoningSum;
  const activeSysAsset: TaskUsageSystemAsset | undefined = detail?.systemAssets.find((a) => a.trackId === selectedSysTrack) ?? detail?.systemAssets[0];
  const isPartialParsed = Boolean(
    detail && trackId === 'all' && detail.transcriptCoverage.missingFiles > 0 && detail.parsedTotal.requests < detail.total.requests,
  );

  return (
    <div className="td-root" data-testid="task-usage-detail">
      {/* Header & breadcrumb */}
      <div className="td-head">
        <div className="td-head-row">
          <button type="button" className="ghost td-back-btn" data-testid="td-back" onClick={onBack}>
            ← 返回任务列表
          </button>
          <div className="td-title-wrap">
            <span className="td-agents">
              {detail?.agents.map((a) => <AgentIcon key={a} agent={a as AgentKind} />)}
            </span>
            <h2 className="td-title" data-testid="td-title" data-private="">
              {detail?.title ?? (loading ? '加载任务明细中…' : '任务明细')}
            </h2>
            {detail?.deleted && <span className="row-tag">已删除</span>}
          </div>
          <div className="td-head-actions">
            {hasRange && (
              <span className="segs td-scope-seg" role="tablist" aria-label="记录范围">
                <button
                  type="button"
                  role="tab"
                  aria-selected={scope === 'all'}
                  className={`seg ${scope === 'all' ? 'on' : ''}`}
                  data-testid="td-scope-all"
                  onClick={() => setScope('all')}
                >
                  全部记录
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={scope === 'range'}
                  className={`seg ${scope === 'range' ? 'on' : ''}`}
                  data-testid="td-scope-range"
                  onClick={() => setScope('range')}
                >
                  {rangeLabel}
                </button>
              </span>
            )}
            {detail?.liveSessionId && onOpenInWorkbench && (
              <button
                type="button"
                className="ghost td-open-btn"
                data-testid="td-open-workbench"
                onClick={() => onOpenInWorkbench(detail.liveSessionId!)}
              >
                在工作台打开 ↗
              </button>
            )}
          </div>
        </div>

        {detail && (
          <div className="td-sub-meta">
            {detail.project && <span className="td-meta-item" data-private="">项目：{detail.project}</span>}
            {detail.models.length > 0 && (
              <span className="td-meta-item">模型：{detail.models.slice(0, 4).join(' / ')}{detail.models.length > 4 ? ` 等 ${detail.models.length} 个` : ''}</span>
            )}
            {detail.startedAt !== null && (
              <span className="td-meta-item">时段：{fmtDateTime(detail.startedAt)} – {fmtDateTime(detail.endedAt)}</span>
            )}
            <span className="td-meta-item">
              轨道：{detail.tracks.filter((t) => t.kind === 'main').length} 主会话
              {detail.tracks.some((t) => t.kind === 'subagent') ? ` + ${detail.tracks.filter((t) => t.kind === 'subagent').length} 子代理` : ''}
            </span>
          </div>
        )}

        {detail && detail.relatedTasks.length > 0 && (
          <div className="td-related" data-testid="td-related">
            <span className="td-related-label">关联委派：</span>
            {detail.relatedTasks.map((rt) => (
              <button
                key={rt.taskId}
                type="button"
                className="td-related-chip"
                onClick={() => onSelectTask(rt.taskId)}
                title={privacy ? undefined : rt.title}
              >
                <span className="td-rel-tag">{rt.relation === 'parent' ? '主任务' : rt.mode ? DELEGATION_MODE_LABEL[rt.mode] : '子任务'}</span>
                {rt.agents.map((a) => <AgentIcon key={a} agent={a as AgentKind} />)}
                <span className="td-rel-title" data-private="">{rt.title}</span>
                <span className="td-rel-tok">{fmt(rt.totalTokens)}</span>
              </button>
            ))}
          </div>
        )}

        {detail && detail.transcriptCoverage.missingFiles > 0 && (
          <div className="td-banner-warn" data-testid="td-missing-banner">
            已读取 {detail.transcriptCoverage.availableFiles}/{detail.transcriptCoverage.totalFiles} 个原始对话文件，
            {detail.transcriptCoverage.missingFiles} 个文件已被 CLI 清理或移动。
            {detail.steps.length > 0
              ? `上方总量展示持久化完整历史（共 ${full(detail.total.requests)} 次请求，${fmt(usageTotal(detail.total))}），下方时间线包含已有文件中的 ${full(detail.parsedTotal.requests)} 次请求（${fmt(usageTotal(detail.parsedTotal))}）。`
              : `下方展示持久化的历史汇总数据（共 ${full(detail.bucketTotal.requests)} 次请求，总量 ${fmt(usageTotal(detail.bucketTotal))}）。`}
          </div>
        )}
      </div>

      {error && <div className="card td-error">{error}</div>}
      {loading && !detail && <div className="card stats-empty">正在解析任务对话与 Token 明细…</div>}

      {detail && activeTotal && (
        <div className={`td-body ${loading ? 'refreshing' : ''}`}>
          {/* KPI Tiles */}
          <div className="tiles td-tiles" data-testid="td-tiles">
            <div className="tile hero" title={full(sum)}>
              <span className="tile-label">{trackId === 'all' ? '任务总 Token' : '当前轨道总 Token'}</span>
              <span className="tile-value" data-testid="td-total">{fmt(sum)}</span>
              <span className="tile-note">
                {full(activeTotal.requests)} 次模型请求
                {isPartialParsed ? `（已解析 ${full(detail.parsedTotal.requests)} 次）` : ''}
              </span>
            </div>
            <div className="tile" title={full(activeTotal.input)}>
              <span className="tile-label">未缓存输入</span>
              <span className="tile-value">{fmt(activeTotal.input)}</span>
              <span className="tile-note">新入上下文（不含缓存）</span>
            </div>
            <div className="tile" title={full(activeTotal.cacheRead)}>
              <span className="tile-label">缓存读取</span>
              <span className="tile-value">{fmt(activeTotal.cacheRead)}</span>
              <span className="tile-note">命中率 {pct(usageCacheHitRate(activeTotal))}</span>
            </div>
            <div className="tile" title={full(activeTotal.cacheWrite)}>
              <span className="tile-label">缓存写入</span>
              <span className="tile-value">{fmt(activeTotal.cacheWrite)}</span>
              <span className="tile-note">建立/重建前缀缓存</span>
            </div>
            <div className="tile" title={full(activeTotal.output)}>
              <span className="tile-label">总输出</span>
              <span className="tile-value">{fmt(activeTotal.output)}</span>
              <span className="tile-note">
                {reasoningSum > 0
                  ? `含推理 ${fmt(reasoningSum)} (${pct(activeTotal.output > 0 ? reasoningSum / activeTotal.output : null)})`
                  : '正文与工具调用参数'}
              </span>
            </div>
            <div className="tile" title={`${full(activePeakCtx.peak)} / ${full(activePeakCtx.cw)}`}>
              <span className="tile-label">峰值上下文</span>
              <span className="tile-value">{fmt(activePeakCtx.peak)}</span>
              <span className="tile-note">
                窗口 {fmt(activePeakCtx.cw)} · 占 {pct(activePeakCtx.cw > 0 ? activePeakCtx.peak / activePeakCtx.cw : null)}
              </span>
            </div>
            <div className="tile">
              <span className="tile-label">执行效率</span>
              <span className="tile-value">{fmtDuration(detail.avgDurationMs)}</span>
              <span className="tile-note">
                {detail.avgTps !== null ? `均速 ${detail.avgTps} tok/s` : '单步平均耗时'}
              </span>
            </div>
          </div>

          {/* Anomaly Diagnosis Section */}
          <div className="card td-anomalies-card" data-testid="td-anomalies">
            <div className="card-head">
              <span className="card-title">消耗异常与优化诊断</span>
              <span className="td-anom-counts">
                {visibleAnomalies.length === 0 ? (
                  <span className="td-pill ok">未发现明显异常</span>
                ) : (
                  <>
                    {visibleAnomalies.filter((a) => a.severity === 'high').length > 0 && (
                      <span className="td-pill high">{visibleAnomalies.filter((a) => a.severity === 'high').length} 项高危</span>
                    )}
                    {visibleAnomalies.filter((a) => a.severity === 'warn').length > 0 && (
                      <span className="td-pill warn">{visibleAnomalies.filter((a) => a.severity === 'warn').length} 项关注</span>
                    )}
                    {visibleAnomalies.filter((a) => a.severity === 'info').length > 0 && (
                      <span className="td-pill info">{visibleAnomalies.filter((a) => a.severity === 'info').length} 项提示</span>
                    )}
                  </>
                )}
                {detail.deduplicatedImpact && detail.deduplicatedImpact.weightedTokens > 0 && (
                  <span
                    className="td-pill info"
                    title={`去重异常步骤加权等效成本：未缓存 ${full(detail.deduplicatedImpact.uncachedInput)} / 缓存写 ${full(detail.deduplicatedImpact.cacheWrite)} / 输出 ${full(detail.deduplicatedImpact.output)} / 缓存读 ${full(detail.deduplicatedImpact.cacheRead)}`}
                  >
                    去重加权 ~{fmt(detail.deduplicatedImpact.weightedTokens)}
                  </span>
                )}
                {detail.liveSessionId && onRelayTask && (
                  <button
                    type="button"
                    className="ghost td-copy-bundle-btn"
                    data-testid="td-relay-btn"
                    title="同 CLI 无损阶段接力：生成确定性检查点并轻装开新会话（保留当前任务与用量归属）"
                    onClick={() => void onRelayTask(detail.taskId)}
                  >
                    阶段接力
                  </button>
                )}
                <button
                  type="button"
                  className="ghost td-copy-bundle-btn"
                  data-testid="td-copy-bundle"
                  title="复制脱敏的结构化 Markdown 诊断包（可直接发给 AI 优化，无需截图）"
                  onClick={() => copyText('diag-bundle', buildDiagnosticBundle(detail, visibleAnomalies))}
                >
                  {copiedId === 'diag-bundle' ? '已复制诊断包' : '复制诊断包'}
                </button>
              </span>
            </div>
            {visibleAnomalies.length === 0 ? (
              <div className="td-healthy">缓存命中稳定、工具返回载荷适中，暂无明显异常消耗信号。</div>
            ) : (
              <div className="td-anom-grid">
                {visibleAnomalies.map((a) => (
                  <div key={a.id} className={`td-anom-item sev-${a.severity}`} data-testid={`td-anom-${a.code}`}>
                    <div className="td-anom-top">
                      <span className={`td-sev-badge sev-${a.severity}`}>{severityLabel(a.severity)}</span>
                      <strong className="td-anom-title">{a.title}</strong>
                      {a.impactBreakdown && a.impactBreakdown.weightedTokens > 0 ? (
                        <span
                          className="td-anom-impact"
                          title={`加权等效 ${full(a.impactBreakdown.weightedTokens)}（未缓存 ${full(a.impactBreakdown.uncachedInput)} · 缓存写 ${full(a.impactBreakdown.cacheWrite)} · 输出 ${full(a.impactBreakdown.output)} · 缓存读 ${full(a.impactBreakdown.cacheRead)}）`}
                        >
                          加权 ~{fmt(a.impactBreakdown.weightedTokens)}
                        </span>
                      ) : a.impactTokens !== undefined && a.impactTokens > 0 ? (
                        <span className="td-anom-impact" title={`估算影响 ${full(a.impactTokens)} tokens`}>
                          影响 ~{fmt(a.impactTokens)}
                        </span>
                      ) : null}
                    </div>
                    <p className="td-anom-summary" data-private="">{a.summary}</p>
                    <p className="td-anom-suggest"><span>优化建议：</span>{a.suggestion}</p>
                    {a.stepIds.length > 0 && (
                      <div className="td-anom-steps">
                        <span className="td-anom-steps-label">定位步骤：</span>
                        {a.stepIds.slice(0, 8).map((sid) => {
                          const sq = stepSeqById.get(sid);
                          if (!sq) return null;
                          return (
                            <button
                              key={sid}
                              type="button"
                              className="td-step-jump"
                              data-testid={`td-jump-${sid}`}
                              onClick={() => jumpToStep(sid)}
                            >
                              #{sq}
                            </button>
                          );
                        })}
                        {a.stepIds.length > 8 && <span className="td-more-count">+{a.stepIds.length - 8} 步</span>}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Two-column visualization: Step Chart + Breakdown/Tools/Tracks */}
          <div className="td-insights-grid">
            <div className="card td-chart-card">
              <div className="card-head">
                <span className="card-title">单步 Token 流转与上下文水位</span>
                <span className="segs" role="tablist" aria-label="图表模式">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={chartMode === 'all'}
                    className={`seg ${chartMode === 'all' ? 'on' : ''}`}
                    onClick={() => setChartMode('all')}
                  >
                    全量构成
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={chartMode === 'delta'}
                    className={`seg ${chartMode === 'delta' ? 'on' : ''}`}
                    onClick={() => setChartMode('delta')}
                  >
                    仅看新增与输出
                  </button>
                </span>
              </div>
              {trackSteps.length > 0 ? (
                <StepFlowChart
                  steps={trackSteps}
                  mode={chartMode}
                  onClickStep={jumpToStep}
                />
              ) : (
                <div className="stats-empty">当前范围暂无可绘制的单步记录。</div>
              )}
              <div className="td-chart-hint">点击任意柱条可直达并展开下方对应步骤；红色圆点标注异常步骤。</div>
            </div>

            <div className="card td-side-card">
              <div className="card-head">
                <span className="segs td-side-tabs" role="tablist">
                  <button type="button" role="tab" aria-selected={insightTab === 'breakdown'} className={`seg ${insightTab === 'breakdown' ? 'on' : ''}`} data-testid="td-tab-breakdown" onClick={() => setInsightTab('breakdown')}>构成拆解</button>
                  <button type="button" role="tab" aria-selected={insightTab === 'tools'} className={`seg ${insightTab === 'tools' ? 'on' : ''}`} data-testid="td-tab-tools" onClick={() => setInsightTab('tools')}>工具消耗 ({visibleToolStats.length})</button>
                  <button type="button" role="tab" aria-selected={insightTab === 'tracks'} className={`seg ${insightTab === 'tracks' ? 'on' : ''}`} data-testid="td-tab-tracks" onClick={() => setInsightTab('tracks')}>会话/子代理 ({detail.tracks.length})</button>
                </span>
              </div>

              {insightTab === 'breakdown' && (
                <div className="td-breakdown" data-testid="td-breakdown-panel">
                  <BreakdownGroup
                    title="上下文新增来源（输入侧归因）"
                    items={activeBreakdown.filter((b) => b.side === 'context')}
                  />
                  <BreakdownGroup
                    title="模型生成输出拆分"
                    items={activeBreakdown.filter((b) => b.side === 'output')}
                  />
                  {activeBreakdown.some((b) => b.side === 'subagent') && (
                    <BreakdownGroup
                      title="子代理 / Swarm 开销占比"
                      items={activeBreakdown.filter((b) => b.side === 'subagent')}
                    />
                  )}
                  <p className="td-breakdown-note">
                    标注说明：<strong>精确</strong>来自模型 API 回报字段；<strong>估算</strong>按中英文密度由原文内容计算或按比例分摊；<strong>反推</strong>由首轮输入扣除显式提示词得出。
                  </p>
                </div>
              )}

              {insightTab === 'tools' && (
                <div className="td-tools-rank" data-testid="td-tools-panel">
                  {visibleToolStats.length === 0 ? (
                    <div className="stats-empty">本任务无工具调用记录。</div>
                  ) : (
                    <table className="td-mini-table">
                      <thead>
                        <tr>
                          <th className="left">工具</th>
                          <th>次数</th>
                          <th>返回总量</th>
                          <th title="该工具每次返回在后续所有轮次中被反复携带的累计估算 Token">复利放大</th>
                        </tr>
                      </thead>
                      <tbody>
                        {visibleToolStats.slice(0, 16).map((t) => (
                          <tr
                            key={t.name}
                            className="clickable"
                            title="点击筛选包含此工具的步骤"
                            onClick={() => {
                              setQuery(t.name);
                              setStepFilter('tool');
                            }}
                          >
                            <td className="left">
                              <span className="td-tool-name">{t.name}</span>
                              {t.errors > 0 && <span className="td-err-chip">{t.errors}错</span>}
                            </td>
                            <td>{t.calls}</td>
                            <td title={`字符 ${full(t.resultChars)}，单次峰值 ${fmt(t.maxResultTokens)}`}>{fmt(t.resultTokens)}</td>
                            <td className={t.amplifiedTokens >= 120_000 ? 'td-hot-num' : ''} title={`约 ${full(t.amplifiedTokens)} tokens`}>
                              {fmt(t.amplifiedTokens)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              )}

              {insightTab === 'tracks' && (
                <div className="td-tracks-list" data-testid="td-tracks-panel">
                  <button
                    type="button"
                    className={`td-track-row ${trackId === 'all' ? 'on' : ''}`}
                    onClick={() => setTrackId('all')}
                  >
                    <span className="td-track-name">全部轨道汇总（{detail.tracks.length}）</span>
                    <span className="td-track-stats">
                      <strong>{fmt(usageTotal(detail.total))}</strong>
                      <span>{full(detail.total.requests)} 步</span>
                    </span>
                  </button>
                  {detail.tracks.map((tr) => (
                    <button
                      key={tr.id}
                      type="button"
                      className={`td-track-row ${trackId === tr.id ? 'on' : ''}`}
                      onClick={() => setTrackId(tr.id)}
                    >
                      <span className="td-track-name">
                        <AgentIcon agent={tr.agent as AgentKind} />
                        <span className={`td-kind-tag ${tr.kind}`}>{tr.kind === 'main' ? '主' : '子'}</span>
                        <span className="td-track-label" data-private="" title={privacy ? undefined : tr.label}>{tr.label}</span>
                        {tr.fileMissing && <span className="row-tag">缺失</span>}
                        {tr.anomalyCount > 0 && <span className="td-err-chip">{tr.anomalyCount}异常</span>}
                      </span>
                      <span className="td-track-stats">
                        <strong>{fmt(usageTotal(tr.counts))}</strong>
                        <span>{tr.stepCount} 步 · {pct(usageCacheHitRate(tr.counts))}</span>
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* System Prompts & Tool Definitions Inspector */}
          {detail.systemAssets.length > 0 && (
            <div className="card td-system-card" data-testid="td-system-assets">
              <div className="card-head td-system-head" onClick={() => setShowSystem((v) => !v)} role="button" tabIndex={0} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setShowSystem((v) => !v); } }}>
                <span className="card-title">
                  {showSystem ? '▾' : '▸'} 系统提示词、规则与工具声明
                </span>
                <span className="td-sys-summary">
                  {activeSysAsset && (
                    <>
                      <span>系统提示词 {fmt(activeSysAsset.systemTokens)}</span>
                      {activeSysAsset.toolsCount > 0 && <span>· {activeSysAsset.toolsCount} 个工具定义 {fmt(activeSysAsset.toolsTokens)}</span>}
                      {activeSysAsset.developerTokens > 0 && <span>· 规则/开发者注入 {fmt(activeSysAsset.developerTokens)}</span>}
                      <span className={`td-acc-tag ${accuracyTag(activeSysAsset.systemAccuracy).cls}`}>
                        {accuracyTag(activeSysAsset.systemAccuracy).text}
                      </span>
                    </>
                  )}
                </span>
              </div>
              {showSystem && activeSysAsset && (
                <div className="td-system-body">
                  {detail.systemAssets.length > 1 && (
                    <div className="td-sys-tabs">
                      {detail.systemAssets.map((sa) => (
                        <button
                          key={sa.id}
                          type="button"
                          className={`seg ${sa.trackId === activeSysAsset.trackId ? 'on' : ''}`}
                          onClick={() => setSelectedSysTrack(sa.trackId)}
                          data-private=""
                        >
                          {sa.trackLabel} ({fmt(sa.systemTokens + sa.toolsTokens)})
                        </button>
                      ))}
                    </div>
                  )}
                  {activeSysAsset.note && <p className="td-sys-note">{activeSysAsset.note}</p>}
                  {activeSysAsset.toolSchemas.length > 0 && (
                    <div className="td-schema-box">
                      <div className="td-sub-heading">注册工具 Schema 消耗分布（共 {activeSysAsset.toolSchemas.length} 个，合计约 {fmt(activeSysAsset.toolsTokens)} tok）</div>
                      <div className="td-schema-chips">
                        {activeSysAsset.toolSchemas.map((ts) => (
                          <span key={ts.name} className="td-schema-chip" title={privacy ? undefined : (ts.description ?? ts.name)}>
                            <code>{ts.name}</code>
                            <span>~{fmt(ts.estimatedTokens)}</span>
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                  {activeSysAsset.blocks.length > 0 && (
                    <div className="td-blocks-stack">
                      {activeSysAsset.blocks.map((blk) => (
                        <ContentBlockCard
                          key={blk.id}
                          block={blk}
                          loaded={blk.contentRef ? loadedContent[contentKey(blk.contentRef)] : undefined}
                          loading={blk.contentRef ? loadingRefs.has(contentKey(blk.contentRef)) : false}
                          copied={copiedId === blk.id}
                          onLoadFull={fetchFullContent}
                          onCopy={copyText}
                        />
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Step-by-Step Flow Timeline */}
          <div className="card td-timeline-card" data-testid="td-timeline">
            <div className="td-tl-toolbar">
              <div className="td-tl-left">
                <span className="card-title">任务流转时间线</span>
                <span className="td-tl-count">
                  {filteredSteps.length > 0
                    ? `第 ${pageStart + 1}–${pageStart + shownSteps.length} / ${filteredSteps.length} 步`
                    : '共 0 步'}
                </span>
                {detail.tracks.length > 1 && (
                  <select
                    className="td-select"
                    aria-label="按轨道筛选"
                    data-testid="td-track-select"
                    value={trackId}
                    onChange={(e) => { setTrackId(e.target.value); setPage(0); }}
                  >
                    <option value="all">全部轨道 ({detail.tracks.length})</option>
                    {detail.tracks.map((tr, idx) => (
                      <option key={tr.id} value={tr.id}>
                        [{tr.kind === 'main' ? '主' : '子'}] {privacy && tr.kind === 'subagent' ? `子代理 #${idx + 1}` : tr.label} ({tr.stepCount}步 · {fmt(usageTotal(tr.counts))})
                      </option>
                    ))}
                  </select>
                )}
              </div>

              <div className="td-tl-controls">
                <input
                  ref={searchRef}
                  type="search"
                  className="td-search"
                  data-testid="td-search"
                  placeholder="搜索提示词、工具名、思考或回复…"
                  value={query}
                  onChange={(e) => { setQuery(e.target.value); setPage(0); }}
                />
                <select
                  className="td-select"
                  aria-label="排序方式"
                  data-testid="td-sort"
                  value={stepSort}
                  onChange={(e) => { setStepSort(e.target.value as StepSort); setPage(0); }}
                >
                  <option value="time">按时间流转</option>
                  <option value="total">单步总 Token ↓</option>
                  <option value="uncached">未缓存输入 ↓</option>
                  <option value="output">输出与推理 ↓</option>
                </select>
                <button
                  type="button"
                  className="ghost td-tiny-btn"
                  onClick={() => setExpandedSteps(new Set(shownSteps.map((s) => s.id)))}
                >
                  展开本页
                </button>
                <button
                  type="button"
                  className="ghost td-tiny-btn"
                  onClick={() => setExpandedSteps(new Set())}
                >
                  全部折叠
                </button>
              </div>
            </div>

            <div className="td-tl-filters" role="group" aria-label="步骤筛选">
              {([
                ['all', `全部 (${trackSteps.length})`],
                ['anomaly', `仅异常 (${anomalyStepsCount})`],
                ['user', '用户提问'],
                ['tool', '工具调用'],
                ['thinking', '含推理'],
                ['error', `含报错 (${errorStepsCount})`],
              ] as [StepFilter, string][]).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  className={`seg ${stepFilter === k ? 'on' : ''}`}
                  data-testid={`td-filter-${k}`}
                  onClick={() => { setStepFilter(k); setPage(0); }}
                >
                  {label}
                </button>
              ))}
            </div>

            {shownSteps.length === 0 ? (
              <div className="stats-empty">没有符合当前筛选条件的步骤。</div>
            ) : (
              <div className="td-step-list">
                {shownSteps.map((step) => (
                  <StepCard
                    key={step.id}
                    step={step}
                    privacy={privacy}
                    cliTools={cliTools}
                    anomalies={step.anomalyIds.map((id) => anomalyById.get(id)).filter((x): x is TaskUsageAnomaly => !!x)}
                    expanded={expandedSteps.has(step.id)}
                    flashing={flashStepId === step.id}
                    contentKey={contentKey}
                    loadedContent={loadedContent}
                    loadingRefs={loadingRefs}
                    copiedId={copiedId}
                    onToggle={() => toggleStep(step.id)}
                    onLoadFull={fetchFullContent}
                    onCopy={copyText}
                  />
                ))}
              </div>
            )}

            {totalPages > 1 && (
              <div className="td-pager" data-testid="td-pager">
                <button type="button" className="ghost" disabled={safePage === 0} onClick={() => setPage(0)}>首页</button>
                <button type="button" className="ghost" disabled={safePage === 0} onClick={() => setPage((p) => Math.max(0, p - 1))}>上一页</button>
                <span className="td-pager-info">第 {safePage + 1} / {totalPages} 页（每页 {PAGE_SIZE} 步）</span>
                <button type="button" className="ghost" disabled={safePage >= totalPages - 1} onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}>下一页</button>
                <button type="button" className="ghost" disabled={safePage >= totalPages - 1} onClick={() => setPage(totalPages - 1)}>末页</button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function BreakdownGroup({ title, items }: { title: string; items: TaskUsageDetailData['breakdown'] }) {
  if (items.length === 0) return null;
  const COLORS: Record<string, string> = {
    system_tools: '#78b3ff',
    tool_results: '#d95926',
    user_prompt: '#199e70',
    developer_inject: '#a682e6',
    reasoning: '#b388ff',
    tool_calls_out: '#3987e5',
    assistant_text: '#c98500',
    subagents: '#e07a9a',
  };
  return (
    <div className="td-bd-group">
      <div className="td-bd-title">{title}</div>
      {items.map((item) => {
        const acc = accuracyTag(item.accuracy);
        return (
          <div key={item.key} className="td-bd-row">
            <div className="td-bd-meta">
              <span className="td-bd-label">
                <span className="swatch" style={{ background: COLORS[item.key] ?? '#78b3ff' }} />
                <span>{item.label}</span>
                <span className={`td-acc-tag ${acc.cls}`}>{acc.text}</span>
                {item.detail && <span className="td-bd-detail">{item.detail}</span>}
              </span>
              <span className="td-bd-val" title={full(item.tokens)}>
                <strong>{fmt(item.tokens)}</strong>
                <span>{pct(item.share)}</span>
              </span>
            </div>
            <div className="td-bd-bar">
              <span style={{ width: `${Math.max(item.share * 100, 1)}%`, background: COLORS[item.key] ?? '#78b3ff' }} />
            </div>
          </div>
        );
      })}
    </div>
  );
}

function StepCard({
  step,
  privacy,
  cliTools,
  anomalies,
  expanded,
  flashing,
  contentKey,
  loadedContent,
  loadingRefs,
  copiedId,
  onToggle,
  onLoadFull,
  onCopy,
}: {
  step: TaskUsageStep;
  privacy: boolean;
  cliTools?: CliToolInfo[];
  anomalies: TaskUsageAnomaly[];
  expanded: boolean;
  flashing: boolean;
  contentKey(ref: string): string;
  loadedContent: Record<string, TaskUsageContentResponse>;
  loadingRefs: Set<string>;
  copiedId: string | null;
  onToggle(): void;
  onLoadFull(ref: string, offset?: number): void;
  onCopy(id: string, text: string): void;
}) {
  const total = usageTotal(step.counts);
  const nonReasOut = Math.max(0, step.counts.output - step.reasoningTokens);
  const barDenom = Math.max(1, total);
  const hasHighAnom = anomalies.some((a) => a.severity === 'high');
  const hasWarnAnom = anomalies.some((a) => a.severity === 'warn');

  return (
    <article
      className={`td-step ${expanded ? 'open' : ''} ${flashing ? 'flash' : ''} ${hasHighAnom ? 'anom-high' : hasWarnAnom ? 'anom-warn' : ''}`}
      data-testid="td-step"
      data-step-id={step.id}
    >
      <div
        className="td-step-head"
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        onClick={onToggle}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onToggle(); } }}
      >
        <div className="td-step-id-row">
          <span className="td-step-caret">{expanded ? '▾' : '▸'}</span>
          <span className="td-step-seq">#{step.seq}</span>
          <span className="td-step-time">{fmtClock(step.at)}</span>
          {step.durationMs !== null && <span className="td-step-dur">{fmtDuration(step.durationMs)}</span>}
          <AgentIcon agent={step.agent as AgentKind} />
          {step.model && <span className="td-model-pill" title={step.model}>{step.model}</span>}
          {step.trackKind === 'subagent' && (
            <span className="td-sub-pill" data-private="" title={privacy ? undefined : step.trackLabel}>子代理</span>
          )}
          <span className={`td-trig-pill trig-${step.triggerKind}`}>
            {step.triggerKind === 'user' ? '用户' : step.triggerKind === 'tool_result' ? '工具返回' : step.triggerKind === 'system' ? '系统' : '续接'}
          </span>
          {anomalies.map((a) => (
            <span key={a.id} className={`td-sev-badge sev-${a.severity}`} title={privacy ? undefined : a.summary}>
              ⚠ {a.title.split('（')[0]}
            </span>
          ))}
        </div>

        <div className="td-step-tokens">
          <span className="td-tok-chip total" title={`单步总计 ${full(total)}`}>
            <strong>{fmt(total)}</strong>
          </span>
          <span className="td-tok-chip in" title={`未缓存输入 ${full(step.counts.input)}`}>
            输入 {fmt(step.counts.input)}
          </span>
          {step.counts.cacheRead > 0 && (
            <span className="td-tok-chip cr" title={`缓存读取 ${full(step.counts.cacheRead)}`}>
              缓存读 {fmt(step.counts.cacheRead)} ({pct(step.cacheHitRate)})
            </span>
          )}
          {step.counts.cacheWrite > 0 && (
            <span className="td-tok-chip cw" title={`缓存写入 ${full(step.counts.cacheWrite)}`}>
              缓存写 {fmt(step.counts.cacheWrite)}
            </span>
          )}
          <span className="td-tok-chip out" title={`总输出 ${full(step.counts.output)}，推理 ${full(step.reasoningTokens)} (${accuracyTag(step.reasoningAccuracy).text})`}>
            输出 {fmt(step.counts.output)}
            {step.reasoningTokens > 0 && ` (推理 ${fmt(step.reasoningTokens)})`}
          </span>
          <span className="td-tok-chip ctx" title={`当前上下文水位 ${full(step.contextTokens)} / ${full(step.contextWindowSize)}`}>
            Ctx {fmt(step.contextTokens)}
            {step.deltaContextTokens !== null && step.deltaContextTokens !== 0 && (
              <em className={step.deltaContextTokens > 0 ? 'up' : 'down'}>
                {step.deltaContextTokens > 0 ? ` +${fmt(step.deltaContextTokens)}` : ` -${fmt(Math.abs(step.deltaContextTokens))}`}
              </em>
            )}
          </span>
        </div>

        {/* Mini stacked token bar */}
        <div className="td-mini-bar" aria-hidden="true">
          {step.counts.cacheRead > 0 && <span style={{ width: `${(step.counts.cacheRead / barDenom) * 100}%`, background: '#3987e5' }} />}
          {step.counts.cacheWrite > 0 && <span style={{ width: `${(step.counts.cacheWrite / barDenom) * 100}%`, background: '#d95926' }} />}
          {step.counts.input > 0 && <span style={{ width: `${(step.counts.input / barDenom) * 100}%`, background: '#199e70' }} />}
          {step.reasoningTokens > 0 && <span style={{ width: `${(step.reasoningTokens / barDenom) * 100}%`, background: '#b388ff' }} />}
          {nonReasOut > 0 && <span style={{ width: `${(nonReasOut / barDenom) * 100}%`, background: '#c98500' }} />}
        </div>

        {/* Compact preview line */}
        <div className="td-step-preview">
          <div className="td-prev-line" data-private="">
            <span className="td-prev-key">触发</span>
            <span className="td-prev-val">{step.triggerSummary}</span>
          </div>
          {(step.tools.length > 0 || step.assistantSummary || step.thinkingSummary) && (
            <div className="td-prev-line">
              <span className="td-prev-key">动作</span>
              <span className="td-prev-actions">
                {step.tools.map((t) => (
                  <span key={t.id} className={`td-action-pill st-${t.status}`} title={privacy ? undefined : `${t.name}: ${t.summary}`}>
                    <code>{t.name}</code>
                    {t.resultTokens > 0 && <span>返回 {fmt(t.resultTokens)}</span>}
                    {t.amplifiedTokens >= 60_000 && <span className="amp">放大 {fmt(t.amplifiedTokens)}</span>}
                  </span>
                ))}
                {step.assistantSummary && (
                  <span className="td-prev-reply" data-private="">{step.assistantSummary}</span>
                )}
                {!step.assistantSummary && step.tools.length === 0 && step.thinkingSummary && (
                  <span className="td-prev-think" data-private="">思考：{step.thinkingSummary}</span>
                )}
              </span>
            </div>
          )}
        </div>
      </div>

      {expanded && (
        <div className="td-step-body" data-testid="td-step-body">
          {anomalies.length > 0 && (
            <div className="td-step-anoms">
              {anomalies.map((a) => (
                <div key={a.id} className={`td-inline-anom sev-${a.severity}`} data-private="">
                  <strong>{a.title}</strong>：{a.summary}
                </div>
              ))}
            </div>
          )}

          {/* Section 1: Triggering Inputs (User / System / Tool Results) */}
          <div className="td-section">
            <div className="td-section-title">
              1. 触发输入与上下文增量（{step.inputs.length} 项）
            </div>
            {step.inputs.length === 0 ? (
              <div className="td-section-empty">无新增显式输入（沿用已有上下文继续生成）。</div>
            ) : (
              <div className="td-blocks-stack">
                {step.inputs.map((blk) => (
                  <ContentBlockCard
                    key={blk.id}
                    block={blk}
                    defaultCollapsed={step.inputs.length > 1 && blk.kind === 'tool_result' && blk.chars > 1200}
                    loaded={blk.contentRef ? loadedContent[contentKey(blk.contentRef)] : undefined}
                    loading={blk.contentRef ? loadingRefs.has(contentKey(blk.contentRef)) : false}
                    copied={copiedId === blk.id}
                    onLoadFull={onLoadFull}
                    onCopy={onCopy}
                  />
                ))}
              </div>
            )}
          </div>

          {/* Section 2: Model Outputs (Thinking / Tool Calls / Assistant Text) */}
          <div className="td-section">
            <div className="td-section-title">
              2. 模型响应（推理 {fmt(step.reasoningTokens)} [{accuracyTag(step.reasoningAccuracy).text}] · 工具调用 {fmt(step.toolCallTokens)} · 正文 {fmt(step.assistantTextTokens)}）
            </div>
            {step.outputs.length === 0 ? (
              <div className="td-section-empty">该步未记录明文输出内容（可能仅返回了 token 计量）。</div>
            ) : (
              <div className="td-blocks-stack">
                {step.outputs.map((blk) => (
                  <ContentBlockCard
                    key={blk.id}
                    block={blk}
                    loaded={blk.contentRef ? loadedContent[contentKey(blk.contentRef)] : undefined}
                    loading={blk.contentRef ? loadingRefs.has(contentKey(blk.contentRef)) : false}
                    copied={copiedId === blk.id}
                    onLoadFull={onLoadFull}
                    onCopy={onCopy}
                  />
                ))}
              </div>
            )}
          </div>

          {/* Section 3: Exact Raw Telemetry Footer */}
          <div className="td-step-foot">
            <span>CLI：{agentLabel(step.agent, cliTools)}</span>
            <span data-private="">轨道：{step.trackLabel} (#{step.trackSeq})</span>
            <span>精确输入：{full(step.counts.input)}</span>
            <span>缓存读：{full(step.counts.cacheRead)}</span>
            <span>缓存写：{full(step.counts.cacheWrite)}</span>
            <span>精确输出：{full(step.counts.output)}</span>
            {step.stopReason && <span>停止原因：{step.stopReason}</span>}
          </div>
        </div>
      )}
    </article>
  );
}

function ContentBlockCard({
  block,
  defaultCollapsed = false,
  loaded,
  loading,
  copied,
  onLoadFull,
  onCopy,
}: {
  block: TaskUsageContentBlock;
  defaultCollapsed?: boolean;
  loaded?: TaskUsageContentResponse;
  loading: boolean;
  copied: boolean;
  onLoadFull(ref: string, offset?: number): void;
  onCopy(id: string, text: string): void;
}) {
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const displayText = loaded ? loaded.text : block.preview;

  return (
    <div className={`td-blk kind-${block.kind} ${block.status === 'error' ? 'is-err' : ''}`}>
      <div className="td-blk-head">
        <button type="button" className="td-blk-toggle" onClick={() => setCollapsed((v) => !v)}>
          <span>{collapsed ? '▸' : '▾'}</span>
          <strong>{block.label}</strong>
        </button>
        {block.meta && <span className="td-blk-meta" data-private="">{block.meta}</span>}
        <span className="td-blk-stats">
          <span>{full(block.chars)} 字符</span>
          <span>≈ {fmt(block.estimatedTokens)} tok</span>
          {block.amplifiedTokens !== undefined && block.amplifiedTokens > block.estimatedTokens && (
            <span className={block.amplifiedTokens >= 100_000 ? 'td-hot-num' : ''} title="压缩前在后续轮次上下文中累计反复携带的估算 Token 上界">
              放大 ≈ {fmt(block.amplifiedTokens)}
            </span>
          )}
        </span>
        <button
          type="button"
          className="ghost td-copy-btn"
          onClick={() => onCopy(block.id, displayText)}
        >
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      {!collapsed && (
        <div className="td-blk-body">
          <pre className="td-blk-pre" data-private="">{displayText}</pre>
          {block.truncated && !loaded && block.contentRef && (
            <div className="td-blk-more">
              <span>当前显示前 {full(block.preview.length)} / {full(block.chars)} 字符</span>
              <button
                type="button"
                className="ghost td-load-full-btn"
                data-testid={`td-load-full-${block.contentRef}`}
                disabled={loading}
                onClick={() => onLoadFull(block.contentRef!, 0)}
              >
                {loading ? '加载中…' : '加载完整内容'}
              </button>
            </div>
          )}
          {loaded && loaded.nextOffset !== null && block.contentRef && (
            <div className="td-blk-more">
              <span>已加载 {full(loaded.text.length)} / {full(loaded.chars)} 字符</span>
              <button
                type="button"
                className="ghost td-load-full-btn"
                data-testid={`td-load-more-${block.contentRef}`}
                disabled={loading}
                onClick={() => onLoadFull(block.contentRef!, loaded.nextOffset!)}
              >
                {loading ? '加载中…' : '继续加载后续内容'}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// Interactive ECharts step-by-step chart with click-to-jump and zoom support
function StepFlowChart({
  steps,
  mode,
  onClickStep,
}: {
  steps: TaskUsageStep[];
  mode: ChartMode;
  onClickStep(stepId: string): void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<import('echarts').ECharts | null>(null);
  const onClickRef = useRef(onClickStep);
  onClickRef.current = onClickStep;

  useEffect(() => {
    let disposed = false;
    let ro: ResizeObserver | null = null;
    const host = hostRef.current;
    if (!host) return;

    void import('echarts').then((echarts) => {
      if (disposed || !hostRef.current) return;
      const chart = echarts.init(hostRef.current, undefined, { renderer: 'canvas' });
      chartRef.current = chart;
      chart.on('click', (params: { dataIndex?: number }) => {
        if (typeof params.dataIndex === 'number' && steps[params.dataIndex]) {
          onClickRef.current(steps[params.dataIndex].id);
        }
      });
      ro = new ResizeObserver(() => {
        if (!disposed) chart.resize();
      });
      ro.observe(hostRef.current);
      renderOption(chart, steps, mode);
    });

    return () => {
      disposed = true;
      ro?.disconnect();
      chartRef.current?.dispose();
      chartRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (chartRef.current) {
      // Rebind click closure for updated steps array
      chartRef.current.off('click');
      chartRef.current.on('click', (params: { dataIndex?: number }) => {
        if (typeof params.dataIndex === 'number' && steps[params.dataIndex]) {
          onClickRef.current(steps[params.dataIndex].id);
        }
      });
      renderOption(chartRef.current, steps, mode);
    }
  }, [steps, mode]);

  return <div className="td-echart" ref={hostRef} data-testid="td-step-chart" />;
}

function renderOption(chart: import('echarts').ECharts, steps: TaskUsageStep[], mode: ChartMode) {
  const cs = getComputedStyle(document.documentElement);
  const text2 = cs.getPropertyValue('--text-2').trim() || '#aeb7ce';
  const text3 = cs.getPropertyValue('--text-3').trim() || '#6e7896';
  const line = cs.getPropertyValue('--line').trim() || 'rgba(148,168,232,0.12)';
  const raised = cs.getPropertyValue('--raised').trim() || '#1c2236';
  const line2 = cs.getPropertyValue('--line-2').trim() || 'rgba(148,168,232,0.2)';
  const text = cs.getPropertyValue('--text').trim() || '#eef1fa';

  const xLabels = steps.map((s) => `#${s.seq}`);
  const cacheRead = steps.map((s) => s.counts.cacheRead);
  const cacheWrite = steps.map((s) => s.counts.cacheWrite);
  const input = steps.map((s) => s.counts.input);
  const reasoning = steps.map((s) => s.reasoningTokens);
  const otherOut = steps.map((s) => Math.max(0, s.counts.output - s.reasoningTokens));
  const ctxLine = steps.map((s) => s.contextTokens);
  const anomalyMarkers = steps.map((s) => {
    if (s.anomalyIds.length === 0) return null;
    return mode === 'all' ? usageTotal(s.counts) : s.counts.input + s.counts.cacheWrite + s.counts.output;
  });

  const series: Array<Record<string, unknown>> = [];
  if (mode === 'all') {
    series.push({ name: '缓存读取', type: 'bar', stack: 'tok', barMaxWidth: 22, itemStyle: { color: '#3987e5' }, data: cacheRead });
  }
  series.push(
    { name: '缓存写入', type: 'bar', stack: 'tok', barMaxWidth: 22, itemStyle: { color: '#d95926' }, data: cacheWrite },
    { name: '未缓存输入', type: 'bar', stack: 'tok', barMaxWidth: 22, itemStyle: { color: '#199e70' }, data: input },
    { name: '推理', type: 'bar', stack: 'tok', barMaxWidth: 22, itemStyle: { color: '#b388ff' }, data: reasoning },
    { name: '正文/工具输出', type: 'bar', stack: 'tok', barMaxWidth: 22, itemStyle: { color: '#c98500' }, data: otherOut },
    {
      name: '上下文水位',
      type: 'line',
      yAxisIndex: mode === 'delta' ? 1 : 0,
      smooth: 0.2,
      showSymbol: false,
      lineStyle: { color: '#78b3ff', width: 1.5, type: 'dashed' },
      itemStyle: { color: '#78b3ff' },
      data: ctxLine,
    },
    {
      name: '异常标记',
      type: 'scatter',
      symbolSize: 8,
      itemStyle: { color: '#f07670', borderColor: '#0c0e17', borderWidth: 1.5 },
      data: anomalyMarkers,
      z: 10,
    },
  );

  const needZoom = steps.length > 50;
  chart.setOption({
    animationDuration: 220,
    grid: { left: 48, right: mode === 'delta' ? 52 : 16, top: 32, bottom: needZoom ? 48 : 26 },
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      backgroundColor: raised,
      borderColor: line2,
      textStyle: { color: text, fontSize: 12 },
      formatter(params: unknown) {
        const list = Array.isArray(params) ? params : [];
        const idx = (list[0] as { dataIndex?: number } | undefined)?.dataIndex;
        if (idx === undefined || !steps[idx]) return '';
        const s = steps[idx];
        const rows = [
          `<div style="font-weight:600;margin-bottom:4px">#${s.seq} · ${fmtClock(s.at)}${s.model ? ` · ${escapeHtml(s.model)}` : ''}</div>`,
          `<div>总计：<b>${full(usageTotal(s.counts))}</b> · Ctx：<b>${fmt(s.contextTokens)}</b> · 命中率：<b>${pct(s.cacheHitRate)}</b></div>`,
          `<div style="color:#aeb7ce;margin-top:3px">输入 ${full(s.counts.input)} · 缓存读 ${full(s.counts.cacheRead)} · 缓存写 ${full(s.counts.cacheWrite)}</div>`,
          `<div style="color:#aeb7ce">输出 ${full(s.counts.output)}（推理 ${full(s.reasoningTokens)}）${s.durationMs !== null ? ` · 耗时 ${fmtDuration(s.durationMs)}` : ''}</div>`,
        ];
        if (s.anomalyIds.length > 0) {
          rows.push(`<div style="color:#f07670;margin-top:3px">⚠ 命中 ${s.anomalyIds.length} 项消耗异常（点击跳转）</div>`);
        }
        return rows.join('');
      },
    },
    legend: {
      top: 0,
      left: 0,
      textStyle: { color: text2, fontSize: 11 },
      itemWidth: 10,
      itemHeight: 8,
    },
    xAxis: {
      type: 'category',
      data: xLabels,
      axisLine: { lineStyle: { color: line2 } },
      axisLabel: { color: text3, fontSize: 10 },
    },
    yAxis: mode === 'delta'
      ? [
          {
            type: 'value',
            axisLabel: { color: text3, fontSize: 10, formatter: (v: number) => fmt(v) },
            splitLine: { lineStyle: { color: line } },
          },
          {
            type: 'value',
            axisLabel: { color: '#78b3ff', fontSize: 10, formatter: (v: number) => fmt(v) },
            splitLine: { show: false },
          },
        ]
      : [
          {
            type: 'value',
            axisLabel: { color: text3, fontSize: 10, formatter: (v: number) => fmt(v) },
            splitLine: { lineStyle: { color: line } },
          },
        ],
    dataZoom: needZoom
      ? [
          { type: 'inside', start: 0, end: 100 },
          {
            type: 'slider',
            height: 16,
            bottom: 4,
            borderColor: line,
            fillerColor: 'rgba(120, 179, 255, 0.16)',
            textStyle: { color: text3, fontSize: 10 },
          },
        ]
      : [],
    series,
  }, true);
}
