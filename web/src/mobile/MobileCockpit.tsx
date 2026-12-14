import { useState } from 'react';
import type {
  CockpitApprovalView,
  CockpitPlaybookView,
  CockpitSnapshot,
  Project,
} from '../../../shared/protocol.ts';
import { mobilePost, newClientMsgId } from './api.ts';

function fmtTtl(expiresAt: number, now: number): string {
  const rem = Math.max(0, Math.floor((expiresAt - now) / 1000));
  if (rem === 0) return '已过期';
  const m = Math.floor(rem / 60);
  const s = rem % 60;
  return m > 0 ? `${m}m${String(s).padStart(2, '0')}s` : `${s}s`;
}

export function MobileCockpit({
  cockpit,
  projects,
  now,
  restricted,
  onNotify,
}: {
  cockpit?: CockpitSnapshot;
  projects: Project[];
  now: number;
  restricted: boolean;
  onNotify(text: string): void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmAprId, setConfirmAprId] = useState<string | null>(null);
  const [aprKeys, setAprKeys] = useState<Record<string, string>>({});
  const [drawerPb, setDrawerPb] = useState<{
    pb: CockpitPlaybookView;
    params: Record<string, unknown>;
    idemKey: string;
    quotaWarn?: string;
  } | null>(null);

  const snap = cockpit;
  const missed = (snap?.schedules ?? []).filter(s => s.missed && !s.missed.dismissed);
  const pendingApprovals = snap?.pendingApprovals ?? [];
  const cards = snap?.cards ?? [];
  const playbooks = (snap?.playbooks ?? []).filter(p => p.allowMobile && !p.approvalOnly);

  const getAprKey = (id: string, decision: string) => {
    const k = `${id}:${decision}`;
    if (aprKeys[k]) return aprKeys[k];
    const created = `mob-apr-${newClientMsgId()}`;
    setAprKeys(prev => ({ ...prev, [k]: created }));
    return created;
  };

  const handleApproval = async (apr: CockpitApprovalView, decision: 'approve' | 'reject') => {
    if (!apr.nonce) return;
    setBusy(`apr:${apr.approvalId}`);
    try {
      await mobilePost(
        `/api/cockpit/approvals/${encodeURIComponent(apr.approvalId)}/decision`,
        {
          decision,
          runId: apr.runId,
          version: apr.version,
          contentSha256: apr.contentSha256,
          nonce: apr.nonce,
        },
        { 'idempotency-key': getAprKey(apr.approvalId, decision) },
      );
      setConfirmAprId(null);
      onNotify(decision === 'approve' ? '审批已通过，收尾脚本已启动' : '已拒绝该审批');
    } catch (e) {
      onNotify((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const handleCatchup = async (scheduleId: string, missedSlotKey: string) => {
    setBusy(`catchup:${scheduleId}`);
    try {
      await mobilePost(
        `/api/cockpit/schedules/${encodeURIComponent(scheduleId)}/catchup`,
        { missedSlotKey },
        { 'idempotency-key': `mob-catchup-${newClientMsgId()}` },
      );
      onNotify('已触发补跑');
    } catch (e) {
      onNotify((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const openDrawer = (pb: CockpitPlaybookView, preset?: Record<string, unknown>) => {
    const defaults: Record<string, unknown> = {};
    for (const s of pb.paramsSchema) {
      if (preset && preset[s.name] !== undefined) defaults[s.name] = preset[s.name];
      else if (s.defaultValue !== undefined) defaults[s.name] = s.defaultValue;
      else if (s.type === 'projectId' && projects[0]) defaults[s.name] = projects[0].id;
      else if (s.enum?.length) defaults[s.name] = s.enum[0];
      else if (s.type === 'boolean') defaults[s.name] = false;
      else defaults[s.name] = '';
    }
    setDrawerPb({ pb, params: defaults, idemKey: `mob-pb-${newClientMsgId()}` });
  };

  const submitDrawer = async (forceOnLowQuota = false) => {
    if (!drawerPb) return;
    setBusy(`pb:${drawerPb.pb.id}`);
    try {
      const clean: Record<string, unknown> = {};
      for (const s of drawerPb.pb.paramsSchema) {
        const v = drawerPb.params[s.name];
        if (v === '' || v === undefined) continue;
        clean[s.name] = s.type === 'number' ? Number(v) : v;
      }
      await mobilePost(
        `/api/cockpit/playbooks/${encodeURIComponent(drawerPb.pb.id)}/trigger`,
        {
          params: clean,
          confirmed: drawerPb.pb.riskLevel === 'write-local',
          forceOnLowQuota,
        },
        { 'idempotency-key': forceOnLowQuota ? `mob-pb-force-${newClientMsgId()}` : drawerPb.idemKey },
      );
      setDrawerPb(null);
      onNotify(`已发车：${drawerPb.pb.name}`);
    } catch (e) {
      const err = e as Error & { code?: string };
      if (err.code === 'quota-low') {
        setDrawerPb(cur => (cur ? { ...cur, quotaWarn: err.message } : null));
      } else {
        onNotify(err.message);
      }
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="mob-cockpit" data-testid="mobile-cockpit">
      {restricted && (
        <div className="mob-cockpit-banner">驾驶舱安全模式：仅开放白名单剧本发车、审批与既有任务验收</div>
      )}

      {snap?.configError && <div className="mob-cockpit-banner is-warn">{snap.configError}</div>}

      {/* Quota Pools */}
      {snap && snap.quotaPools.length > 0 && (
        <div className="mob-cockpit-quotas">
          {snap.quotaPools.map(q => (
            <span key={`${q.agent}:${q.pool}`} className={`mob-pill compact ${q.status !== 'ok' && !q.expired ? 'is-warn' : 'is-live'}`}>
              {q.poolLabel} {q.expired ? '已重置' : `${Math.round(q.usedPercent)}%`}
            </span>
          ))}
        </div>
      )}

      {/* Pending Approvals */}
      {pendingApprovals.length > 0 && (
        <section className="mob-cockpit-block">
          <div className="mob-cockpit-sec-title">待审批（{pendingApprovals.length}）</div>
          {pendingApprovals.map(apr => (
            <div key={apr.approvalId} className="mob-cockpit-card is-approval" data-testid={`mob-approval-${apr.approvalId}`}>
              <div className="mob-cockpit-card-head">
                <strong>{apr.title}</strong>
                <span className="mob-pill compact is-warn">{fmtTtl(apr.expiresAt, now)}</span>
              </div>
              <p className="mob-cockpit-summary">{apr.summary}</p>
              <div className="mob-cockpit-meta">
                <span>SHA {apr.contentSha256.slice(0, 10)}</span>
                <span>{apr.artifacts.length} 文件</span>
              </div>
              {apr.artifacts[0] && (
                <pre className="mob-cockpit-pre">{apr.artifacts[0].previewText.slice(0, 400)}</pre>
              )}
              {!apr.allowMobileApprove ? (
                <div className="mob-cockpit-meta">此审批仅限桌面端批准</div>
              ) : confirmAprId === apr.approvalId ? (
                <div className="mob-cockpit-actions">
                  <button
                    type="button"
                    className="mob-btn primary compact"
                    disabled={busy !== null}
                    onClick={() => void handleApproval(apr, 'approve')}
                  >
                    确认通过并执行
                  </button>
                  <button type="button" className="mob-btn ghost compact" onClick={() => setConfirmAprId(null)}>
                    取消
                  </button>
                </div>
              ) : (
                <div className="mob-cockpit-actions">
                  <button
                    type="button"
                    className="mob-btn primary compact"
                    disabled={busy !== null}
                    onClick={() => setConfirmAprId(apr.approvalId)}
                  >
                    通过
                  </button>
                  <button
                    type="button"
                    className="mob-btn danger compact"
                    disabled={busy !== null}
                    onClick={() => void handleApproval(apr, 'reject')}
                  >
                    拒绝
                  </button>
                </div>
              )}
            </div>
          ))}
        </section>
      )}

      {/* Missed Schedules */}
      {missed.length > 0 && (
        <section className="mob-cockpit-block">
          <div className="mob-cockpit-sec-title">已错过待补跑</div>
          {missed.map(s => (
            <div key={s.id} className="mob-cockpit-card is-warn">
              <div className="mob-cockpit-card-head">
                <strong>{s.name}</strong>
                <span className="mob-pill compact is-warn">错过 {s.missed!.missedCount} 次</span>
              </div>
              <div className="mob-cockpit-actions">
                <button
                  type="button"
                  className="mob-btn primary compact"
                  disabled={busy !== null}
                  onClick={() => void handleCatchup(s.id, s.missed!.latestSlotKey)}
                >
                  一键补跑
                </button>
              </div>
            </div>
          ))}
        </section>
      )}

      {/* Routine & Connector Cards */}
      {cards.length > 0 && (
        <section className="mob-cockpit-block">
          <div className="mob-cockpit-sec-title">今日卡片</div>
          {cards.map(c => (
            <div key={`${c.sourceKind}:${c.sourceId}:${c.id}`} className={`mob-cockpit-card ${c.degraded ? 'is-warn' : ''}`}>
              <div className="mob-cockpit-card-head">
                <strong>{c.title}</strong>
                <span className="mob-cockpit-meta">{c.sourceName}{c.stale ? ' · 缓存' : ''}</span>
              </div>
              {c.summary && <p className="mob-cockpit-summary">{c.summary}</p>}
              {c.metrics && c.metrics.length > 0 && (
                <div className="mob-cockpit-metrics">
                  {c.metrics.map((m, i) => (
                    <span key={i} className="mob-pill compact">{m.label} {m.value}</span>
                  ))}
                </div>
              )}
              {c.suggestedPlaybook && (() => {
                const targetPb = playbooks.find(p => p.id === c.suggestedPlaybook!.playbookId);
                if (!targetPb) return null;
                return (
                  <div className="mob-cockpit-actions">
                    <button
                      type="button"
                      className="mob-btn compact"
                      onClick={() => openDrawer(targetPb, c.suggestedPlaybook!.params)}
                    >
                      {c.suggestedPlaybook.label}
                    </button>
                  </div>
                );
              })()}
            </div>
          ))}
        </section>
      )}

      {/* Whitelisted Playbook Launchers */}
      <section className="mob-cockpit-block">
        <div className="mob-cockpit-sec-title">白名单剧本发车</div>
        {playbooks.length === 0 ? (
          <div className="mob-empty-card">暂无对手机端开放的白名单剧本</div>
        ) : (
          <div className="mob-cockpit-pb-list">
            {playbooks.map(pb => (
              <button key={pb.id} type="button" className="mob-btn mob-cockpit-pb-btn" onClick={() => openDrawer(pb)}>
                <span>{pb.name}</span>
                <span className="mob-cockpit-meta">{pb.kind === 'cli_session' ? pb.agent : pb.riskLevel}</span>
              </button>
            ))}
          </div>
        )}
      </section>

      {/* Playbook Parameter Sheet */}
      {drawerPb && (
        <div className="mob-cockpit-sheet-backdrop" onClick={() => setDrawerPb(null)}>
          <div className="mob-cockpit-sheet" onClick={e => e.stopPropagation()}>
            <h3>{drawerPb.pb.name}</h3>
            {drawerPb.pb.description && <p className="mob-cockpit-summary">{drawerPb.pb.description}</p>}
            {drawerPb.pb.paramsSchema.map(s => (
              <label key={s.name} className="mob-cockpit-field">
                <span>{s.label}{s.required ? ' *' : ''}</span>
                {s.type === 'projectId' ? (
                  <select
                    value={String(drawerPb.params[s.name] ?? '')}
                    onChange={e => setDrawerPb(d => (d ? { ...d, params: { ...d.params, [s.name]: e.target.value } } : null))}
                  >
                    {projects.map(p => (
                      <option key={p.id} value={p.id}>{p.name}</option>
                    ))}
                  </select>
                ) : s.enum ? (
                  <select
                    value={String(drawerPb.params[s.name] ?? '')}
                    onChange={e => setDrawerPb(d => (d ? { ...d, params: { ...d.params, [s.name]: e.target.value } } : null))}
                  >
                    {s.enum.map(v => <option key={v} value={v}>{v}</option>)}
                  </select>
                ) : (
                  <input
                    type={s.type === 'number' ? 'number' : 'text'}
                    value={String(drawerPb.params[s.name] ?? '')}
                    onChange={e => setDrawerPb(d => (d ? { ...d, params: { ...d.params, [s.name]: e.target.value } } : null))}
                  />
                )}
              </label>
            ))}
            {drawerPb.quotaWarn && <div className="mob-cockpit-banner is-warn">{drawerPb.quotaWarn}</div>}
            <div className="mob-cockpit-actions">
              <button type="button" className="mob-btn ghost compact" onClick={() => setDrawerPb(null)}>取消</button>
              {drawerPb.quotaWarn ? (
                <button type="button" className="mob-btn warn compact" disabled={busy !== null} onClick={() => void submitDrawer(true)}>
                  仍要启动
                </button>
              ) : (
                <button type="button" className="mob-btn primary compact" disabled={busy !== null} onClick={() => void submitDrawer(false)}>
                  {busy ? '发车中…' : '确认发车'}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
