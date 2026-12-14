import { useMemo, useState } from 'react';
import type {
  CockpitApprovalView,
  CockpitCardView,
  CockpitPlaybookView,
  CockpitSnapshot,
  GitInfo,
  Project,
  SessionInfo,
  Task,
} from '../../shared/protocol.ts';
import { needsList, reviewList, waitText } from './util.ts';

function genIdempotencyKey(prefix: string): string {
  const c = globalThis.crypto as Crypto | undefined;
  const rnd = c?.randomUUID ? c.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  return `${prefix}-${rnd}`.slice(0, 96);
}

async function cockpitPost<T>(url: string, body: unknown, idempotencyKey?: string): Promise<T> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  const json = (await res.json().catch(() => ({}))) as T & { error?: string; code?: string };
  if (!res.ok) {
    throw Object.assign(new Error(json.error || `请求失败 (${res.status})`), { status: res.status, code: json.code, extra: json });
  }
  return json;
}

function fmtShortTime(ts?: number): string {
  if (!ts) return '-';
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fmtTtl(expiresAt: number, now: number): string {
  const rem = Math.max(0, Math.floor((expiresAt - now) / 1000));
  if (rem === 0) return '已过期';
  const m = Math.floor(rem / 60);
  const s = rem % 60;
  return m > 0 ? `${m}分${String(s).padStart(2, '0')}秒` : `${s}秒`;
}

const RUN_STATUS_LABEL: Record<string, string> = {
  claimed: '已抢占',
  running: '运行中',
  awaiting_approval: '待审批',
  approved_executing: '执行中',
  succeeded: '成功',
  failed: '失败',
  rejected: '已拒绝',
  expired: '已过期',
  invalidated: '已作废',
  timed_out: '已超时',
  unknown_outcome: '结果未知',
  stalled: '卡死待核查',
};

const RISK_LABEL: Record<string, string> = {
  read: '只读',
  'write-local': '本地写入',
  external: '外部动作',
};

interface PlaybookModalState {
  playbook: CockpitPlaybookView;
  params: Record<string, unknown>;
  idemKey: string;
  needQuotaConfirm?: string;
  submitting: boolean;
  error: string;
}

export function CockpitView({
  visible,
  cockpit,
  projects,
  tasks,
  sessions,
  git,
  now,
  onOpenSession,
  onOpenProject,
  onAddProjectFromRegistry,
  onCockpitUpdated,
  onNotice,
}: {
  visible: boolean;
  cockpit?: CockpitSnapshot;
  projects: Project[];
  tasks: Task[];
  sessions: SessionInfo[];
  git: Record<string, GitInfo | null>;
  now: number;
  onOpenSession(sessionId: string): void;
  onOpenProject(projectId: string): void;
  onAddProjectFromRegistry(name: string, dirPath: string): Promise<void>;
  onCockpitUpdated(next: CockpitSnapshot): void;
  onNotice(msg: string): void;
}) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [modal, setModal] = useState<PlaybookModalState | null>(null);
  const [expandedApproval, setExpandedApproval] = useState<string | null>(null);
  const [confirmApproveId, setConfirmApproveId] = useState<string | null>(null);
  const [runsOpen, setRunsOpen] = useState(false);

  const sessionsById = useMemo(() => new Map(sessions.map(s => [s.id, s])), [sessions]);
  const tasksById = useMemo(() => new Map(tasks.map(t => [t.id, t])), [tasks]);
  const projectsById = useMemo(() => new Map(projects.map(p => [p.id, p])), [projects]);
  const needs = useMemo(() => {
    const sids = needsList({ tasks, sessions });
    return sids
      .map(sid => {
        const s = sessionsById.get(sid);
        const t = s ? tasksById.get(s.taskId) : undefined;
        return t ? { task: t, session: s } : null;
      })
      .filter((x): x is { task: Task; session: SessionInfo } => Boolean(x));
  }, [tasks, sessions, sessionsById, tasksById]);
  const reviews = useMemo(() => {
    const sids = reviewList({ tasks, sessions });
    return sids
      .map(sid => {
        const s = sessionsById.get(sid);
        const t = s ? tasksById.get(s.taskId) : undefined;
        return t ? { task: t, session: s } : null;
      })
      .filter((x): x is { task: Task; session: SessionInfo } => Boolean(x));
  }, [tasks, sessions, sessionsById, tasksById]);

  if (!visible) return null;

  const snap: CockpitSnapshot = cockpit ?? {
    configured: false,
    configWarnings: [],
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    hasProjectGroups: false,
    groups: [],
    projectLinks: {},
    connectors: [],
    cards: [],
    playbooks: [],
    schedules: [],
    runs: [],
    pendingApprovals: [],
    locks: [],
    quotaPools: [],
    updatedAt: now,
  };

  const missedSchedules = snap.schedules.filter(s => s.missed && !s.missed.dismissed);
  const attentionRuns = snap.runs.filter(r => r.status === 'unknown_outcome' || r.status === 'stalled');
  const taintedLocks = snap.locks.filter(l => l.state === 'tainted');

  const todayText = new Date(now).toLocaleDateString('zh-CN', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    weekday: 'short',
  });

  const handleReload = async () => {
    setBusyId('reload');
    try {
      const next = await cockpitPost<CockpitSnapshot>('/api/cockpit/reload', {});
      onCockpitUpdated(next);
      onNotice('已重新加载总控台配置');
    } catch (e) {
      onNotice((e as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleRefreshConnectors = async (id = 'all') => {
    setBusyId(`conn:${id}`);
    try {
      const next = await cockpitPost<CockpitSnapshot>(`/api/cockpit/connectors/${encodeURIComponent(id)}/refresh`, {});
      onCockpitUpdated(next);
      onNotice(id === 'all' ? '已刷新全部只读连接器' : '已刷新连接器');
    } catch (e) {
      onNotice((e as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleCatchup = async (scheduleId: string, missedSlotKey: string) => {
    const key = genIdempotencyKey(`catchup-${scheduleId}`);
    setBusyId(`catchup:${scheduleId}`);
    try {
      await cockpitPost(`/api/cockpit/schedules/${encodeURIComponent(scheduleId)}/catchup`, { missedSlotKey }, key);
      onNotice('已触发补跑任务');
    } catch (e) {
      onNotice((e as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleDismiss = async (scheduleId: string) => {
    const key = genIdempotencyKey(`dismiss-${scheduleId}`);
    setBusyId(`dismiss:${scheduleId}`);
    try {
      await cockpitPost(`/api/cockpit/schedules/${encodeURIComponent(scheduleId)}/dismiss`, {}, key);
      onNotice('已忽略本次错过提醒');
    } catch (e) {
      onNotice((e as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleApproval = async (apr: CockpitApprovalView, decision: 'approve' | 'reject') => {
    if (!apr.nonce) return;
    const key = genIdempotencyKey(`apr-${apr.approvalId}-${decision}`);
    setBusyId(`apr:${apr.approvalId}`);
    try {
      await cockpitPost(
        `/api/cockpit/approvals/${encodeURIComponent(apr.approvalId)}/decision`,
        {
          decision,
          runId: apr.runId,
          version: apr.version,
          contentSha256: apr.contentSha256,
          nonce: apr.nonce,
        },
        key,
      );
      setConfirmApproveId(null);
      onNotice(decision === 'approve' ? '审批已通过，确定性收尾脚本已启动' : '已拒绝该审批卡');
    } catch (e) {
      onNotice((e as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleResolveRun = async (runId: string, releaseTaintedLock: boolean) => {
    const key = genIdempotencyKey(`resolve-${runId}`);
    setBusyId(`resolve:${runId}`);
    try {
      await cockpitPost(
        `/api/cockpit/runs/${encodeURIComponent(runId)}/resolve`,
        { note: '桌面端人工核查已确认', releaseTaintedLock },
        key,
      );
      onNotice(releaseTaintedLock ? '已标定解决并释放污染锁' : '已标定解决');
    } catch (e) {
      onNotice((e as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleReleaseLock = async (lockKeyHash: string) => {
    const key = genIdempotencyKey(`lock-${lockKeyHash}`);
    setBusyId(`lock:${lockKeyHash}`);
    try {
      await cockpitPost(`/api/cockpit/locks/${encodeURIComponent(lockKeyHash)}/release`, {}, key);
      onNotice('已人工释放仓库锁');
    } catch (e) {
      onNotice((e as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const openPlaybookModal = (pb: CockpitPlaybookView, presetParams?: Record<string, unknown>) => {
    const defaults: Record<string, unknown> = {};
    for (const s of pb.paramsSchema) {
      if (presetParams && presetParams[s.name] !== undefined) defaults[s.name] = presetParams[s.name];
      else if (s.defaultValue !== undefined) defaults[s.name] = s.defaultValue;
      else if (s.type === 'projectId' && projects[0]) defaults[s.name] = projects[0].id;
      else if (s.enum?.length) defaults[s.name] = s.enum[0];
      else if (s.type === 'boolean') defaults[s.name] = false;
      else defaults[s.name] = '';
    }
    setModal({
      playbook: pb,
      params: defaults,
      idemKey: genIdempotencyKey(`pb-${pb.id}`),
      submitting: false,
      error: '',
    });
  };

  const submitPlaybookModal = async (forceOnLowQuota = false) => {
    if (!modal || modal.submitting) return;
    const pb = modal.playbook;
    const cleanParams: Record<string, unknown> = {};
    for (const s of pb.paramsSchema) {
      const v = modal.params[s.name];
      if (v === '' || v === undefined) continue;
      cleanParams[s.name] = s.type === 'number' ? Number(v) : v;
    }
    // Use a fresh key when changing forceOnLowQuota payload so requestHash matches
    const idemKey = forceOnLowQuota ? genIdempotencyKey(`pb-force-${pb.id}`) : modal.idemKey;
    setModal(m => (m ? { ...m, submitting: true, error: '' } : null));
    try {
      const res = await cockpitPost<{ run: { linkedSessionId?: string; playbookName: string } }>(
        `/api/cockpit/playbooks/${encodeURIComponent(pb.id)}/trigger`,
        {
          params: cleanParams,
          confirmed: pb.riskLevel === 'write-local',
          forceOnLowQuota,
        },
        idemKey,
      );
      setModal(null);
      onNotice(`已发车：${pb.name}`);
      if (res.run?.linkedSessionId) onOpenSession(res.run.linkedSessionId);
    } catch (e) {
      const err = e as Error & { code?: string };
      if (err.code === 'quota-low') {
        setModal(m => (m ? { ...m, submitting: false, needQuotaConfirm: err.message, error: '' } : null));
      } else {
        setModal(m => (m ? { ...m, submitting: false, error: err.message } : null));
      }
    }
  };

  // Group cards & playbooks by track
  const trackList = snap.hasProjectGroups
    ? snap.groups
    : [{ id: 'ungrouped', name: '全部项目与日常流', order: 1, projectIds: projects.map(p => p.id), unregisteredProjects: [] }];
  const knownGroupIds = new Set(trackList.map(g => g.id));
  const cardsForGroup = (gid: string): CockpitCardView[] =>
    snap.cards.filter(c => (knownGroupIds.has(c.groupId) ? c.groupId === gid : gid === trackList[trackList.length - 1]?.id));
  const playbooksForGroup = (gid: string): CockpitPlaybookView[] =>
    snap.playbooks.filter(
      p => !p.approvalOnly && (knownGroupIds.has(p.groupId) ? p.groupId === gid : gid === trackList[trackList.length - 1]?.id),
    );

  return (
    <section className="cockpit-view" data-testid="cockpit-view">
      <header className="cockpit-head">
        <div className="cockpit-head-left">
          <h1>今日驾驶舱</h1>
          <span className="cockpit-date">{todayText}</span>
          <span className={`cockpit-cfg-badge ${snap.configError ? 'is-err' : snap.configured ? 'is-on' : ''}`}>
            {snap.configError ? '配置异常（已启用安全收口）' : snap.configured ? '已接入私有总控配置' : '标准工作台模式'}
          </span>
        </div>
        <div className="cockpit-head-actions">
          {snap.connectors.length > 0 && (
            <button
              type="button"
              className="ghost"
              data-testid="cockpit-refresh-connectors"
              disabled={busyId !== null}
              onClick={() => void handleRefreshConnectors('all')}
            >
              {busyId === 'conn:all' ? '刷新中…' : '刷新连接器'}
            </button>
          )}
          <button
            type="button"
            className="ghost"
            data-testid="cockpit-reload-config"
            disabled={busyId !== null}
            onClick={() => void handleReload()}
          >
            {busyId === 'reload' ? '重载中…' : '重载配置'}
          </button>
        </div>
      </header>

      {snap.configError && (
        <div className="cockpit-alert is-danger" data-testid="cockpit-config-error">
          <strong>私有配置文件异常：</strong>
          <span>{snap.configError}（移动端已保持驾驶舱安全收口，修复后点击「重载配置」）</span>
        </div>
      )}

      {snap.configWarnings.length > 0 && (
        <div className="cockpit-alert is-warn">
          <strong>配置护栏提示（{snap.configWarnings.length} 条）：</strong>
          <span>{snap.configWarnings.join('；')}</span>
        </div>
      )}

      {/* Quota Pools Strip (read-only from quota.json; never auto-switches CLI) */}
      {snap.quotaPools.length > 0 && (
        <div className="cockpit-quota-strip" data-testid="cockpit-quota-strip">
          {snap.quotaPools.map(q => (
            <div key={`${q.agent}:${q.pool}`} className={`cockpit-quota-pill is-${q.status}`}>
              <span className="cockpit-quota-name">{q.poolLabel}</span>
              <strong className="cockpit-num">{q.expired ? '已重置' : `已用 ${Math.round(q.usedPercent)}%`}</strong>
              <span className="cockpit-quota-meta">
                采样 {fmtShortTime(q.sampledAt)}
                {q.status !== 'ok' && !q.expired ? ' · 建议延后或人工换模' : ''}
              </span>
            </div>
          ))}
        </div>
      )}

      {/* Priority Action Required Zone */}
      {(snap.pendingApprovals.length > 0 || missedSchedules.length > 0 || attentionRuns.length > 0 || taintedLocks.length > 0 || needs.length > 0 || reviews.length > 0) && (
        <div className="cockpit-section" data-testid="cockpit-action-zone">
          <h2 className="cockpit-section-title">优先处理</h2>

          {/* Pending Approvals */}
          {snap.pendingApprovals.map(apr => (
            <div key={apr.approvalId} className="cockpit-card is-approval" data-testid={`approval-card-${apr.approvalId}`}>
              <div className="cockpit-card-top">
                <div className="cockpit-card-title-row">
                  <span className={`cockpit-tag is-${apr.riskLevel === 'external' ? 'danger' : 'warn'}`}>
                    {RISK_LABEL[apr.riskLevel] ?? apr.riskLevel}
                  </span>
                  <strong>{apr.title}</strong>
                  {apr.targetLabel && <span className="cockpit-sub">{apr.targetLabel}</span>}
                </div>
                <span className="cockpit-ttl cockpit-num">剩余 {fmtTtl(apr.expiresAt, now)}</span>
              </div>
              <p className="cockpit-summary">{apr.summary}</p>
              <div className="cockpit-meta-line cockpit-num">
                <span>SHA-256: {apr.contentSha256.slice(0, 12)}</span>
                <span>版本 v{apr.version}</span>
                <span>{apr.artifacts.length} 个受审产物</span>
                <button
                  type="button"
                  className="ghost compact"
                  onClick={() => setExpandedApproval(cur => (cur === apr.approvalId ? null : apr.approvalId))}
                >
                  {expandedApproval === apr.approvalId ? '收起产物预览' : '查看产物内容'}
                </button>
              </div>
              {expandedApproval === apr.approvalId && (
                <div className="cockpit-artifacts-box">
                  {apr.artifacts.map(art => (
                    <div key={art.id} className="cockpit-artifact-item">
                      <div className="cockpit-artifact-head">
                        <span>{art.label}</span>
                        <span className="cockpit-num">{art.sha256.slice(0, 12)} · {art.sizeBytes} B</span>
                      </div>
                      <pre className="cockpit-artifact-pre">{art.previewText}</pre>
                    </div>
                  ))}
                </div>
              )}
              <div className="cockpit-card-actions">
                {confirmApproveId === apr.approvalId ? (
                  <>
                    <span className="cockpit-confirm-hint">确认已核对产物内容并执行确定性脚本？</span>
                    <button
                      type="button"
                      className="primary"
                      disabled={busyId !== null}
                      onClick={() => void handleApproval(apr, 'approve')}
                    >
                      确认通过并执行
                    </button>
                    <button type="button" className="ghost" onClick={() => setConfirmApproveId(null)}>
                      取消
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      className="primary"
                      disabled={busyId !== null}
                      onClick={() => setConfirmApproveId(apr.approvalId)}
                    >
                      通过并执行
                    </button>
                    <button
                      type="button"
                      className="ghost"
                      disabled={busyId !== null}
                      onClick={() => void handleApproval(apr, 'reject')}
                    >
                      拒绝
                    </button>
                  </>
                )}
              </div>
            </div>
          ))}

          {/* Missed Schedules */}
          {missedSchedules.map(sched => (
            <div key={sched.id} className="cockpit-strip is-warn" data-testid={`missed-schedule-${sched.id}`}>
              <div>
                <strong>{sched.name}</strong>
                <span className="cockpit-sub">
                  已错过 {sched.missed!.missedCount} 次（最近 {sched.missed!.latestSlotKey.split(':').slice(1).join(':')} ·{' '}
                  {sched.missed!.reason === 'runner-busy' ? '槽位忙跳过' : '休眠/停机跳过'}）
                </span>
              </div>
              <div className="cockpit-strip-actions">
                <button
                  type="button"
                  className="primary compact"
                  disabled={busyId !== null}
                  onClick={() => void handleCatchup(sched.id, sched.missed!.latestSlotKey)}
                >
                  一键补跑
                </button>
                <button
                  type="button"
                  className="ghost compact"
                  disabled={busyId !== null}
                  onClick={() => void handleDismiss(sched.id)}
                >
                  忽略
                </button>
              </div>
            </div>
          ))}

          {/* Stalled / Unknown Outcome Runs */}
          {attentionRuns.map(run => (
            <div key={run.runId} className="cockpit-strip is-danger" data-testid={`attention-run-${run.runId}`}>
              <div>
                <strong>{run.playbookName} · {RUN_STATUS_LABEL[run.status]}</strong>
                <span className="cockpit-sub">{run.error || '请人工核查后再决定是否补跑（绝不自动重试）'}</span>
              </div>
              <div className="cockpit-strip-actions">
                <button
                  type="button"
                  className="ghost compact"
                  disabled={busyId !== null}
                  onClick={() => void handleResolveRun(run.runId, run.status === 'stalled')}
                >
                  {run.status === 'stalled' ? '确认已核查并释放锁' : '确认已核查'}
                </button>
              </div>
            </div>
          ))}

          {/* Orphaned Tainted Locks */}
          {taintedLocks
            .filter(l => !attentionRuns.some(r => r.runId === l.runId))
            .map(l => (
              <div key={l.lockKeyHash} className="cockpit-strip is-danger">
                <div>
                  <strong>污染仓库锁 · {l.label || l.lockKeyHash}</strong>
                  <span className="cockpit-sub">关联 Run {l.runId} · 确认无孤儿进程后可手动释放</span>
                </div>
                <button
                  type="button"
                  className="ghost compact"
                  disabled={busyId !== null}
                  onClick={() => void handleReleaseLock(l.lockKeyHash)}
                >
                  强制释放锁
                </button>
              </div>
            ))}

          {/* Existing Shoal Needs-You / Review Queue */}
          {(needs.length > 0 || reviews.length > 0) && (
            <div className="cockpit-shoal-queue">
              {needs.map(({ task: t, session: s }) => {
                const p = projectsById.get(t.projectId);
                return (
                  <button
                    key={t.id}
                    type="button"
                    className="cockpit-queue-item is-needs"
                    onClick={() => onOpenSession(s.id)}
                  >
                    <span className="cockpit-tag is-warn">需要你</span>
                    <span className="cockpit-queue-proj">{p?.name ?? '项目'}</span>
                    <span className="cockpit-queue-title">{t.title}</span>
                    <span className="cockpit-sub cockpit-num">{waitText(Math.max(0, now - s.statusSince))}</span>
                  </button>
                );
              })}
              {reviews.map(({ task: t, session: s }) => {
                const p = projectsById.get(t.projectId);
                return (
                  <button
                    key={t.id}
                    type="button"
                    className="cockpit-queue-item is-review"
                    onClick={() => onOpenSession(s.id)}
                  >
                    <span className="cockpit-tag is-info">待验收</span>
                    <span className="cockpit-queue-proj">{p?.name ?? '项目'}</span>
                    <span className="cockpit-queue-title">{t.title}</span>
                    <span className="cockpit-sub cockpit-num">{waitText(Math.max(0, now - t.phaseSince))}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Track-grouped Overview */}
      <div className="cockpit-tracks" data-testid="cockpit-tracks">
        {trackList.map(grp => {
          const grpCards = cardsForGroup(grp.id);
          const grpPlaybooks = playbooksForGroup(grp.id);
          return (
            <section key={grp.id} className="cockpit-track" data-testid={`cockpit-track-${grp.id}`}>
              <div className="cockpit-track-head">
                <h2>{grp.name}</h2>
                <span className="cockpit-sub cockpit-num">
                  {grp.projectIds.length} 个工作台项目
                  {grp.unregisteredProjects.length > 0 ? ` · ${grp.unregisteredProjects.length} 个仅注册` : ''}
                </span>
              </div>

              {/* Projects in track */}
              {(grp.projectIds.length > 0 || grp.unregisteredProjects.length > 0) && (
                <div className="cockpit-proj-chips">
                  {grp.projectIds.map(pid => {
                    const p = projectsById.get(pid);
                    if (!p) return null;
                    const g = git[pid];
                    const link = snap.projectLinks[pid];
                    const pNeeds = needs.filter(x => x.task.projectId === pid).length;
                    const pRev = reviews.filter(x => x.task.projectId === pid).length;
                    return (
                      <button key={pid} type="button" className="cockpit-proj-chip" onClick={() => onOpenProject(pid)}>
                        <span className="cockpit-proj-name">{p.name}</span>
                        {link?.stage && <span className="cockpit-chip-meta">{link.stage}</span>}
                        {g && g.dirty > 0 && <span className="cockpit-chip-dirty cockpit-num">+{g.dirty}</span>}
                        {(pNeeds > 0 || pRev > 0) && (
                          <span className="cockpit-chip-badge cockpit-num">{pNeeds + pRev}</span>
                        )}
                      </button>
                    );
                  })}
                  {grp.unregisteredProjects.map(reg => (
                    <div key={reg.registryId} className="cockpit-proj-chip is-unregistered">
                      <span className="cockpit-proj-name">{reg.name}</span>
                      {reg.stage && <span className="cockpit-chip-meta">{reg.stage}</span>}
                      {reg.path && (
                        <button
                          type="button"
                          className="ghost compact"
                          onClick={() => void onAddProjectFromRegistry(reg.name, reg.path!)}
                        >
                          加入工作台
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}

              {/* Read-only connector & scheduled brief cards */}
              {grpCards.length > 0 && (
                <div className="cockpit-cards-grid">
                  {grpCards.map(c => (
                    <article
                      key={`${c.sourceKind}:${c.sourceId}:${c.id}`}
                      className={`cockpit-card ${c.degraded ? 'is-degraded' : ''} ${c.severity ? `sev-${c.severity}` : ''}`}
                    >
                      <div className="cockpit-card-top">
                        <strong>{c.title}</strong>
                        <span className="cockpit-sub">
                          {c.sourceName}
                          {c.stale ? ' · 缓存' : ''}
                        </span>
                      </div>
                      {c.summary && <p className="cockpit-summary">{c.summary}</p>}
                      {c.metrics && c.metrics.length > 0 && (
                        <div className="cockpit-metrics">
                          {c.metrics.map((m, idx) => (
                            <div key={idx} className={`cockpit-metric tone-${m.tone ?? 'neutral'}`}>
                              <span className="cockpit-metric-label">{m.label}</span>
                              <strong className="cockpit-num">{m.value}</strong>
                            </div>
                          ))}
                        </div>
                      )}
                      {c.items && c.items.length > 0 && (
                        <ul className="cockpit-card-items">
                          {c.items.map((it, idx) => (
                            <li key={idx}>
                              <span className="cockpit-item-title">{it.title}</span>
                              {it.subtitle && <span className="cockpit-sub">{it.subtitle}</span>}
                              {it.badge && <span className={`cockpit-tag is-${it.tone ?? 'neutral'}`}>{it.badge}</span>}
                            </li>
                          ))}
                        </ul>
                      )}
                      <div className="cockpit-card-actions">
                        {c.degraded && c.sourceKind === 'connector' && (
                          <button
                            type="button"
                            className="ghost compact"
                            disabled={busyId !== null}
                            onClick={() => void handleRefreshConnectors(c.sourceId)}
                          >
                            重试连接器
                          </button>
                        )}
                        {c.suggestedPlaybook && (() => {
                          const targetPb = snap.playbooks.find(p => p.id === c.suggestedPlaybook!.playbookId && !p.approvalOnly);
                          if (!targetPb) return null;
                          return (
                            <button
                              type="button"
                              className="ghost compact"
                              onClick={() => openPlaybookModal(targetPb, c.suggestedPlaybook!.params)}
                            >
                              {c.suggestedPlaybook.label}
                            </button>
                          );
                        })()}
                      </div>
                    </article>
                  ))}
                </div>
              )}

              {/* Whitelisted Playbook Launchers */}
              {grpPlaybooks.length > 0 && (
                <div className="cockpit-playbooks-bar">
                  {grpPlaybooks.map(pb => (
                    <button
                      key={pb.id}
                      type="button"
                      className="cockpit-pb-btn"
                      data-testid={`playbook-btn-${pb.id}`}
                      onClick={() => openPlaybookModal(pb)}
                    >
                      <span>{pb.name}</span>
                      <span className="cockpit-pb-kind">{pb.kind === 'cli_session' ? pb.agent : RISK_LABEL[pb.riskLevel]}</span>
                    </button>
                  ))}
                </div>
              )}
            </section>
          );
        })}
      </div>

      {/* Recent Runs Collapsible */}
      {snap.runs.length > 0 && (
        <div className="cockpit-runs-section">
          <button type="button" className="ghost" onClick={() => setRunsOpen(v => !v)}>
            {runsOpen ? '收起近期运行账本' : `查看近期运行账本（${snap.runs.length}）`}
          </button>
          {runsOpen && (
            <div className="cockpit-runs-list">
              {snap.runs.slice(0, 20).map(r => (
                <div key={r.runId} className="cockpit-run-row">
                  <span className={`cockpit-tag is-${r.status === 'succeeded' ? 'ok' : r.status === 'failed' || r.status === 'stalled' ? 'danger' : 'info'}`}>
                    {RUN_STATUS_LABEL[r.status] ?? r.status}
                  </span>
                  <strong>{r.playbookName}</strong>
                  <span className="cockpit-sub">{r.trigger.source} · {fmtShortTime(r.createdAt)}</span>
                  <span className="cockpit-run-summary">{r.summary || r.error || '-'}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Controlled Playbook Trigger Modal */}
      {modal && (
        <div className="cockpit-modal-backdrop" role="dialog" aria-modal="true">
          <div className="cockpit-modal">
            <h3>{modal.playbook.name}</h3>
            {modal.playbook.description && <p className="cockpit-summary">{modal.playbook.description}</p>}
            <div className="cockpit-modal-fields">
              {modal.playbook.paramsSchema.map(schema => (
                <label key={schema.name} className="cockpit-field">
                  <span>{schema.label}{schema.required ? ' *' : ''}</span>
                  {schema.type === 'projectId' ? (
                    <select
                      value={String(modal.params[schema.name] ?? '')}
                      onChange={e => setModal(m => (m ? { ...m, params: { ...m.params, [schema.name]: e.target.value } } : null))}
                    >
                      {projects.map(p => (
                        <option key={p.id} value={p.id}>{p.name}</option>
                      ))}
                    </select>
                  ) : schema.enum ? (
                    <select
                      value={String(modal.params[schema.name] ?? '')}
                      onChange={e => setModal(m => (m ? { ...m, params: { ...m.params, [schema.name]: e.target.value } } : null))}
                    >
                      {schema.enum.map(v => (
                        <option key={v} value={v}>{v}</option>
                      ))}
                    </select>
                  ) : schema.type === 'boolean' ? (
                    <input
                      type="checkbox"
                      checked={Boolean(modal.params[schema.name])}
                      onChange={e => setModal(m => (m ? { ...m, params: { ...m.params, [schema.name]: e.target.checked } } : null))}
                    />
                  ) : (
                    <input
                      type={schema.type === 'number' ? 'number' : 'text'}
                      value={String(modal.params[schema.name] ?? '')}
                      onChange={e => setModal(m => (m ? { ...m, params: { ...m.params, [schema.name]: e.target.value } } : null))}
                    />
                  )}
                </label>
              ))}
            </div>
            {modal.playbook.riskLevel === 'write-local' && (
              <div className="cockpit-alert is-warn">该剧本将操作本地工作区（受仓库互斥锁保护），确认后启动。</div>
            )}
            {modal.needQuotaConfirm && (
              <div className="cockpit-alert is-warn">
                <strong>额度紧张提醒：</strong>
                <span>{modal.needQuotaConfirm}</span>
              </div>
            )}
            {modal.error && <div className="cockpit-alert is-danger">{modal.error}</div>}
            <div className="cockpit-modal-actions">
              <button type="button" className="ghost" disabled={modal.submitting} onClick={() => setModal(null)}>
                取消
              </button>
              {modal.needQuotaConfirm ? (
                <button type="button" className="primary" disabled={modal.submitting} onClick={() => void submitPlaybookModal(true)}>
                  仍要启动（不切 CLI）
                </button>
              ) : (
                <button type="button" className="primary" disabled={modal.submitting} onClick={() => void submitPlaybookModal(false)}>
                  {modal.submitting ? '提交中…' : '确认发车'}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
