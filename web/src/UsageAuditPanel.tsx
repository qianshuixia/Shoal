import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AgentKind,
  AuditSignatureStatus,
  CliToolInfo,
  Project,
  UsageAuditAnomalyGroup,
  UsageAuditReport,
} from '../../shared/protocol.ts';
import { agentLabel } from '../../shared/protocol.ts';
import { AgentTilePicker } from './AgentTilePicker.tsx';
import { fmtTokens } from './util.ts';

type AuditDays = '7' | '30' | 'all';

const DAYS_OPTIONS: [AuditDays, string][] = [
  ['7', '近 7 天'],
  ['30', '近 30 天'],
  ['all', '全部'],
];

const STATUS_LABEL: Record<AuditSignatureStatus, string> = {
  open: '待处理',
  dispatched: '已派修',
  resolved: '已解决',
  ignored: '已忽略',
};

function buildOptimizationDraftPrompt(g: UsageAuditAnomalyGroup, days: AuditDays): string {
  const rangeStr = days === 'all' ? '全时段' : `近 ${days} 天`;
  const bd = g.impactBreakdown;
  const tasksLines = g.topTasks.slice(0, 5).map(
    (t, i) => `${i + 1}. [${t.agent}] ${t.title}（项目：${t.project || '未知'} · 加权等效 ~${fmtTokens(t.weightedTokens)} · ID: \`${t.taskId.slice(0, 8)}\`）`,
  );
  return [
    `请针对 Shoal 上下文异常签名 \`${g.signature}\` 做根因排查与运行态优化（统计窗口：${rangeStr}）：`,
    '',
    '## 量化证据（脱敏摘要）',
    `- 异常签名：\`${g.signature}\`（级别：${g.severity}，命中 ${g.affectedTasks} 个任务 / ${g.occurrences} 次，每百请求 ${g.per100Requests} 次${g.trendDeltaPer100 !== undefined && g.trendDeltaPer100 !== null ? `，较上一等长窗口 ${g.trendDeltaPer100 > 0 ? '+' : ''}${g.trendDeltaPer100}` : ''}）`,
    `- 加权等效成本：~${fmtTokens(bd.weightedTokens)}（未缓存输入 ${fmtTokens(bd.uncachedInput)} · 缓存写入 ${fmtTokens(bd.cacheWrite)} · 输出 ${fmtTokens(bd.output)} · 缓存读取 ${fmtTokens(bd.cacheRead)}）`,
    `- 典型现象：${g.sampleSummary}`,
    `- 诊断建议：${g.suggestion}`,
    '',
    '## Top 样本任务',
    ...(tasksLines.length ? tasksLines : ['（无样本）']),
    '',
    '## 预期优化原则与验收口径',
    '1. 严禁靠堆砌束缚模型的禁令规则或粗暴拒绝工具来“硬压指标”，优先用顺应大模型自然执行路径的工程手段（工具返回形态、阶段接力、缓存保护、参数校验）。',
    '2. 明确改动范围、补充回归测试，并说明优化发布后如何通过 `shoal audit --days 7` 对比新任务的每百请求异常率与未缓存/写入占比。',
  ].join('\n');
}

export function UsageAuditPanel({
  visible,
  projects,
  agents,
  cliTools,
  onSelectTask,
  onOpenSession,
  onNotice,
}: {
  visible: boolean;
  projects: Project[];
  agents: AgentKind[];
  cliTools?: CliToolInfo[];
  onSelectTask(taskId: string): void;
  onOpenSession?(sessionId: string): void;
  onNotice?(msg: string): void;
}) {
  const [days, setDays] = useState<AuditDays>('7');
  const [projectId, setProjectId] = useState<string>('');
  const [agentFilter, setAgentFilter] = useState<string>('');
  const [hideIgnored, setHideIgnored] = useState(true);
  const [report, setReport] = useState<UsageAuditReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [busySig, setBusySig] = useState<string | null>(null);
  const autoRefreshedKey = useRef('');

  // Editable optimization task draft modal state (Codex B5: explicit target project, prompt & permission preview)
  const [draftGroup, setDraftGroup] = useState<UsageAuditAnomalyGroup | null>(null);
  const [draftProjectId, setDraftProjectId] = useState('');
  const [draftAgent, setDraftAgent] = useState<AgentKind>('agy');
  const [draftTitle, setDraftTitle] = useState('');
  const [draftPrompt, setDraftPrompt] = useState('');
  const [submittingDraft, setSubmittingDraft] = useState(false);

  const loadAudit = useCallback(async (forceRefresh = false) => {
    const q = new URLSearchParams({ days });
    if (projectId) q.set('projectId', projectId);
    if (agentFilter) q.set('agent', agentFilter);
    if (forceRefresh) q.set('refresh', '1');
    if (forceRefresh) setRefreshing(true);
    else setLoading(true);
    try {
      const res = await fetch(`/api/usage/audit?${q}`);
      const body = await res.json();
      if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
      setReport(body as UsageAuditReport);
      setError('');
    } catch (e) {
      setError(`读取异常审计失败：${(e as Error).message}`);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [days, projectId, agentFilter]);

  useEffect(() => {
    if (!visible) return;
    void loadAudit(false);
  }, [visible, loadAudit]);

  // First open shows cached snapshot immediately; if pending tasks remain, trigger one
  // non-blocking background refresh automatically so users don't have to click manually.
  useEffect(() => {
    if (!visible || !report || report.pendingTasks <= 0 || refreshing || loading) return;
    const key = `${days}|${projectId}|${agentFilter}|${report.totalTasks}|${report.pendingTasks}`;
    if (autoRefreshedKey.current === key) return;
    autoRefreshedKey.current = key;
    const t = setTimeout(() => void loadAudit(true), 120);
    return () => clearTimeout(t);
  }, [visible, report, days, projectId, agentFilter, refreshing, loading, loadAudit]);

  const updateSignatureStatus = useCallback(async (signature: string, status: AuditSignatureStatus, taskId?: string) => {
    setBusySig(signature);
    try {
      const res = await fetch('/api/usage/audit/status', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ signature, status, ...(taskId ? { taskId } : {}) }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
      setReport(prev => prev ? {
        ...prev,
        anomalyGroups: prev.anomalyGroups.map(g => (
          g.signature === signature
            ? {
                ...g,
                action: status === 'open' ? undefined : body.action,
                regressedAfterResolve: status === 'resolved' ? false : g.regressedAfterResolve,
              }
            : g
        )),
      } : prev);
      onNotice?.(`异常「${signature}」已标记为${STATUS_LABEL[status]}`);
    } catch (e) {
      onNotice?.(`更新异常状态失败：${(e as Error).message}`);
    } finally {
      setBusySig(null);
    }
  }, [onNotice]);

  const openDraftModal = useCallback((g: UsageAuditAnomalyGroup) => {
    const preferredProj = (projectId && projects.find(p => p.id === projectId)?.id)
      || projects.find(p => p.name === g.topTasks[0]?.project)?.id
      || projects[0]?.id
      || '';
    const defaultAgent = (agents.includes('agy') ? 'agy' : agents[0] ?? 'claude') as AgentKind;
    setDraftGroup(g);
    setDraftProjectId(preferredProj);
    setDraftAgent(defaultAgent);
    setDraftTitle(`优化上下文异常：${g.signature}`);
    setDraftPrompt(buildOptimizationDraftPrompt(g, days));
  }, [projectId, projects, agents, days]);

  const submitOptimizationTask = useCallback(async () => {
    if (!draftGroup || !draftProjectId || !draftPrompt.trim()) return;
    setSubmittingDraft(true);
    try {
      const res = await fetch('/api/tasks', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          projectId: draftProjectId,
          agent: draftAgent,
          title: draftTitle.trim() || `优化上下文异常：${draftGroup.signature}`,
          prompt: draftPrompt.trim(),
        }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
      await updateSignatureStatus(draftGroup.signature, 'dispatched', body.task?.id);
      setDraftGroup(null);
      onNotice?.(`已派发优化任务「${body.task?.title ?? draftTitle}」`);
      if (body.session?.id && onOpenSession) onOpenSession(body.session.id);
    } catch (e) {
      onNotice?.(`创建优化任务失败：${(e as Error).message}`);
    } finally {
      setSubmittingDraft(false);
    }
  }, [draftGroup, draftProjectId, draftAgent, draftTitle, draftPrompt, updateSignatureStatus, onNotice, onOpenSession]);

  const visibleGroups = (report?.anomalyGroups ?? []).filter(g => !hideIgnored || g.action?.status !== 'ignored');

  return (
    <div className="audit-panel" data-testid="usage-audit-panel">
      <div className="stats-filters audit-filters">
        {DAYS_OPTIONS.map(([d, label]) => (
          <button
            key={d}
            type="button"
            className={`seg ${days === d ? 'on' : ''}`}
            data-testid={`audit-days-${d}`}
            onClick={() => setDays(d)}
          >
            {label}
          </button>
        ))}
        <select
          className="audit-select"
          aria-label="筛选项目"
          value={projectId}
          onChange={(e) => setProjectId(e.target.value)}
        >
          <option value="">全部项目</option>
          {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <select
          className="audit-select"
          aria-label="筛选 CLI"
          value={agentFilter}
          onChange={(e) => setAgentFilter(e.target.value)}
        >
          <option value="">全部 CLI</option>
          {(['agy', 'claude', 'codex', 'pi'] as AgentKind[]).map(a => (
            <option key={a} value={a}>{agentLabel(a, cliTools)}</option>
          ))}
        </select>
        <label className="audit-check">
          <input type="checkbox" checked={hideIgnored} onChange={(e) => setHideIgnored(e.target.checked)} />
          隐藏已忽略
        </label>
        <button
          type="button"
          className="ghost audit-refresh-btn"
          data-testid="audit-refresh-btn"
          disabled={refreshing}
          onClick={() => void loadAudit(true)}
        >
          {refreshing ? '扫描中…' : report && report.pendingTasks > 0 ? `刷新扫描 (${report.pendingTasks} 待更新)` : '刷新扫描'}
        </button>
      </div>

      {error && <div className="form-error">{error}</div>}
      {loading && !report && <div className="stats-empty">正在读取增量审计索引…</div>}

      {report && (
        <>
          <div className="tiles audit-tiles">
            <div className="tile">
              <span className="tile-label">审计覆盖</span>
              <span className="tile-value">{report.analyzedTasks} / {report.totalTasks}</span>
              <span className="tile-note">检测器 v{report.detectorVersion} · {report.totalRequests.toLocaleString('en-US')} 请求</span>
            </div>
            <div className="tile">
              <span className="tile-label">加权总成本</span>
              <span className="tile-value">{fmtTokens(report.totalBreakdown.weightedTokens)}</span>
              <span className="tile-note">未缓存+写 {fmtTokens(report.totalBreakdown.uncachedInput + report.totalBreakdown.cacheWrite)}</span>
            </div>
            <div className="tile">
              <span className="tile-label">去重异常加权</span>
              <span className="tile-value">{fmtTokens(report.deduplicatedAnomalyImpact.weightedTokens)}</span>
              <span className="tile-note">
                占加权基线 {report.totalBreakdown.weightedTokens > 0 ? `${Math.round((report.deduplicatedAnomalyImpact.weightedTokens / report.totalBreakdown.weightedTokens) * 100)}%` : '0%'}
              </span>
            </div>
            <div className="tile">
              <span className="tile-label">分 CLI 覆盖</span>
              <span className="tile-note audit-cli-pills">
                {report.cliCoverage.map(c => (
                  <span key={c.agent} className="td-pill info">
                    {c.agent} {c.analyzedTasks}/{c.tasks} · {fmtTokens(c.breakdown.weightedTokens)}
                  </span>
                ))}
              </span>
            </div>
          </div>

          <div className="card">
            <div className="card-head">
              <span className="card-title">高频上下文异常治理榜（按加权成本降序）</span>
              <span className="muted">同签名去重 · 支持一键生成可编辑优化任务草稿</span>
            </div>
            {visibleGroups.length === 0 ? (
              <div className="td-healthy">当前筛选范围内暂无待处理异常。</div>
            ) : (
              <div className="audit-group-list">
                {visibleGroups.map(g => {
                  const st = g.action?.status ?? 'open';
                  const delta = g.trendDeltaPer100;
                  return (
                    <div key={g.signature} className={`td-anom-item sev-${g.severity} audit-group-card`} data-testid={`audit-group-${g.signature}`}>
                      <div className="td-anom-top">
                        <span className={`td-sev-badge sev-${g.severity}`}>{g.severity === 'high' ? '高危' : g.severity === 'warn' ? '关注' : '提示'}</span>
                        <strong className="td-anom-title">{g.signature}</strong>
                        <span className={`td-pill ${g.regressedAfterResolve ? 'high' : st === 'resolved' ? 'ok' : st === 'dispatched' ? 'warn' : 'info'}`}>
                          {g.regressedAfterResolve ? '已修后复发' : STATUS_LABEL[st]}
                        </span>
                        <span className="td-anom-impact">
                          加权 ~{fmtTokens(g.impactBreakdown.weightedTokens)}
                        </span>
                      </div>
                      <div className="audit-group-metrics">
                        <span>命中 {g.affectedTasks} 任务 / {g.occurrences} 次</span>
                        <span>每百请求 {g.per100Requests} 次</span>
                        {delta !== undefined && delta !== null && (
                          <span className={delta > 0 ? 'audit-delta-up' : delta < 0 ? 'audit-delta-down' : 'muted'}>
                            较前窗口 {delta > 0 ? `+${delta}` : delta}
                          </span>
                        )}
                        <span className="muted">
                          未缓存+写 {fmtTokens(g.impactBreakdown.uncachedInput + g.impactBreakdown.cacheWrite)} · 缓存读 {fmtTokens(g.impactBreakdown.cacheRead)}
                        </span>
                      </div>
                      <p className="td-anom-summary">{g.sampleSummary}</p>
                      <div className="audit-group-foot">
                        <div className="audit-top-tasks">
                          {g.topTasks.slice(0, 3).map(t => (
                            <button
                              key={t.taskId}
                              type="button"
                              className="td-step-jump"
                              title={`查看任务明细：${t.title}`}
                              onClick={() => onSelectTask(t.taskId)}
                            >
                              {t.title.slice(0, 18)}{t.title.length > 18 ? '…' : ''} ({fmtTokens(t.weightedTokens)})
                            </button>
                          ))}
                        </div>
                        <div className="audit-group-actions">
                          <button
                            type="button"
                            className="ghost audit-act-btn"
                            data-testid={`audit-dispatch-${g.signature}`}
                            disabled={projects.length === 0}
                            onClick={() => openDraftModal(g)}
                          >
                            派发优化任务
                          </button>
                          {st !== 'resolved' && (
                            <button
                              type="button"
                              className="ghost audit-act-btn"
                              disabled={busySig === g.signature}
                              onClick={() => void updateSignatureStatus(g.signature, 'resolved')}
                            >
                              标记已修
                            </button>
                          )}
                          {st !== 'ignored' ? (
                            <button
                              type="button"
                              className="ghost audit-act-btn"
                              disabled={busySig === g.signature}
                              onClick={() => void updateSignatureStatus(g.signature, 'ignored')}
                            >
                              忽略
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="ghost audit-act-btn"
                              disabled={busySig === g.signature}
                              onClick={() => void updateSignatureStatus(g.signature, 'open')}
                            >
                              重开
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="audit-hotspots-grid">
            <div className="card">
              <div className="card-head"><span className="card-title">超大载荷工具 Top 8（按原始载荷）</span></div>
              {report.topOversizedTools.length === 0 ? <div className="td-healthy">无超大载荷记录</div> : (
                <table className="usage-table">
                  <thead><tr><th>工具</th><th>次数</th><th>原始载荷</th><th>携带放大</th></tr></thead>
                  <tbody>
                    {report.topOversizedTools.slice(0, 8).map(t => (
                      <tr key={t.name}>
                        <td><code>{t.name}</code></td>
                        <td>{t.calls}</td>
                        <td>{fmtTokens(t.rawTokens)}</td>
                        <td>{fmtTokens(t.amplifiedTokens)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
            <div className="card">
              <div className="card-head"><span className="card-title">高频报错工具 Top 8</span></div>
              {report.topErrorTools.length === 0 ? <div className="td-healthy">无工具报错记录</div> : (
                <table className="usage-table">
                  <thead><tr><th>工具</th><th>报错次数</th><th>CLI 分布</th></tr></thead>
                  <tbody>
                    {report.topErrorTools.slice(0, 8).map(t => (
                      <tr key={t.name}>
                        <td><code>{t.name}</code></td>
                        <td>{t.errors}</td>
                        <td>{Object.entries(t.byCli).map(([k, v]) => `${k}:${v}`).join(' · ')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </>
      )}

      {draftGroup && (
        <div className="modal-back" role="dialog" aria-modal="true" aria-label="预览并派发优化任务" onClick={() => !submittingDraft && setDraftGroup(null)}>
          <div className="modal audit-draft-modal" onClick={(e) => e.stopPropagation()} data-testid="audit-draft-modal">
            <div className="modal-head">
              <strong>派发上下文优化任务（确认前可编辑）</strong>
              <button type="button" className="ghost" disabled={submittingDraft} onClick={() => setDraftGroup(null)}>取消</button>
            </div>
            <div className="audit-draft-form">
              <label>
                <span>目标项目（权限边界）</span>
                <select value={draftProjectId} onChange={(e) => setDraftProjectId(e.target.value)}>
                  {projects.map(p => <option key={p.id} value={p.id}>{p.name} ({p.path})</option>)}
                </select>
              </label>
              <div className="audit-draft-field">
                <span>执行 CLI</span>
                <AgentTilePicker
                  agents={agents}
                  cliTools={cliTools}
                  value={draftAgent}
                  onChange={(a) => { if (a) setDraftAgent(a); }}
                  disabled={submittingDraft}
                  compact
                  testId="audit-draft-agent"
                  ariaLabel="选择执行 CLI"
                />
              </div>
              <label>
                <span>任务标题</span>
                <input type="text" value={draftTitle} onChange={(e) => setDraftTitle(e.target.value)} />
              </label>
              <label>
                <span>优化任务说明（已脱敏，可直接修改）</span>
                <textarea rows={11} value={draftPrompt} onChange={(e) => setDraftPrompt(e.target.value)} />
              </label>
            </div>
            <div className="modal-foot">
              <span className="muted">创建后将自动把「{draftGroup.signature}」标为已派修</span>
              <button
                type="button"
                className="primary"
                data-testid="audit-draft-submit"
                disabled={submittingDraft || !draftProjectId || !draftPrompt.trim()}
                onClick={() => void submitOptimizationTask()}
              >
                {submittingDraft ? '创建中…' : '确认创建并派发'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
