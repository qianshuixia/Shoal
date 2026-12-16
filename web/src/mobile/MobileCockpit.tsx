import { useMemo, useState } from 'react';
import type {
  AgentKind,
  ButlerActionView,
  ButlerLaneView,
  ButlerTodoItem,
  CockpitApprovalView,
  CockpitBatchTriggerResponse,
  CockpitPlaybookView,
  CockpitRunOrigin,
  CockpitSnapshot,
  Project,
} from '../../../shared/protocol.ts';
import { mobileDelete, mobilePatch, mobilePost, newClientMsgId } from './api.ts';

export interface MobileCockpitProps {
  cockpit?: CockpitSnapshot;
  projects: readonly Project[];
  agents?: readonly AgentKind[];
  now: number;
  restricted: boolean;
  onNotify: (msg: string) => void;
}

function fmtCountdown(expiresAt: number, now: number): string {
  const left = Math.max(0, Math.floor((expiresAt - now) / 1000));
  if (left <= 0) return '已过期';
  return `${Math.floor(left / 60)}m${String(left % 60).padStart(2, '0')}s`;
}

export function MobileCockpit({ cockpit, projects, agents = [], now, restricted, onNotify }: MobileCockpitProps) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [captureMode, setCaptureMode] = useState<'todo' | 'idea'>('todo');
  const [captureText, setCaptureText] = useState('');
  const [laneOpenMap, setLaneOpenMap] = useState<Record<string, boolean>>({});
  const [showAllPlaybooks, setShowAllPlaybooks] = useState(false);
  const [confirmApproval, setConfirmApproval] = useState<{ apr: CockpitApprovalView; decision: 'approve' | 'reject' } | null>(null);
  const [triggerSheet, setTriggerSheet] = useState<{
    pb: CockpitPlaybookView;
    agent?: AgentKind;
    values: Record<string, string | number | boolean>;
    selectedProjectIds?: string[];
    projectFilter?: 'group' | 'all';
    perProjectAgents?: Record<string, AgentKind>;
    showPerProjectAgent?: boolean;
    projectOrigins?: Record<string, CockpitRunOrigin>;
    dueProjectIds?: string[];
    origin?: CockpitRunOrigin;
    originProjectId?: string;
    confirmed: boolean;
    forceOnLowQuota: boolean;
    idempotencyKey: string;
    quotaError?: string;
    error?: string;
    batchResult?: CockpitBatchTriggerResponse;
  } | null>(null);

  const missed = useMemo(
    () => (cockpit?.schedules ?? []).filter((s) => s.missed && !s.missed.dismissed),
    [cockpit?.schedules],
  );
  const playbooksById = useMemo(
    () => new Map((cockpit?.playbooks ?? []).map((p) => [p.id, p])),
    [cockpit?.playbooks],
  );
  const todosById = useMemo(
    () => new Map((cockpit?.todos ?? []).map((t) => [t.id, t])),
    [cockpit?.todos],
  );
  const lanes: ButlerLaneView[] = useMemo(() => cockpit?.lanes ?? [], [cockpit?.lanes]);
  const personalActions: ButlerActionView[] = useMemo(
    () => cockpit?.personalActions ?? [],
    [cockpit?.personalActions],
  );

  if (!cockpit) {
    return (
      <div className="mob-empty-card">
        <div className="mob-sub">正在同步管家状态…</div>
      </div>
    );
  }

  const openTrigger = (
    pb: CockpitPlaybookView,
    preset?: Record<string, unknown>,
    origin?: CockpitRunOrigin,
    batchOpts?: {
      projectIds?: string[];
      dueProjectIds?: string[];
      projectOrigins?: Record<string, CockpitRunOrigin>;
    },
  ) => {
    const projectParamField = pb.paramsSchema.find((s) => s.type === 'projectId');
    const isMultiProjectCli = pb.kind === 'cli_session' && Boolean(projectParamField);
    const groupProjects = pb.groupId
      ? projects.filter((p) => cockpit.projectLinks[p.id]?.groupId === pb.groupId)
      : [];
    const fallbackProjectId = groupProjects[0]?.id ?? projects[0]?.id ?? '';

    const values: Record<string, string | number | boolean> = {};
    for (const s of pb.paramsSchema) {
      if (preset && preset[s.name] !== undefined) values[s.name] = preset[s.name] as string | number | boolean;
      else if (s.defaultValue !== undefined) values[s.name] = s.defaultValue;
      else if (s.type === 'projectId') values[s.name] = fallbackProjectId;
      else if (s.enum && s.enum.length > 0) values[s.name] = s.enum[0];
      else if (s.type === 'boolean') values[s.name] = false;
      else values[s.name] = '';
    }

    let selectedProjectIds: string[] | undefined;
    let projectFilter: 'group' | 'all' | undefined;
    let dueProjectIds: string[] | undefined = batchOpts?.dueProjectIds;
    let projectOrigins: Record<string, CockpitRunOrigin> | undefined = batchOpts?.projectOrigins;

    if (isMultiProjectCli) {
      const validIds = new Set(projects.map((p) => p.id));
      if (batchOpts?.projectIds && batchOpts.projectIds.length > 0) {
        selectedProjectIds = [...new Set(batchOpts.projectIds.filter((id) => validIds.has(id)))];
      } else if (typeof preset?.projectId === 'string' && validIds.has(preset.projectId)) {
        selectedProjectIds = [preset.projectId];
      } else {
        const autoDue: string[] = [];
        const autoOrigins: Record<string, CockpitRunOrigin> = {};
        for (const lane of lanes) {
          for (const act of lane.actions) {
            if (act.liveState === 'idle' && act.playbookId === pb.id && act.projectId && validIds.has(act.projectId)) {
              if (!autoDue.includes(act.projectId)) {
                autoDue.push(act.projectId);
                autoOrigins[act.projectId] = {
                  kind: act.kind === 'todo' ? 'todo' : act.kind === 'routine' ? 'routine' : 'suggestion',
                  ...(act.todoId ? { todoId: act.todoId } : {}),
                  ...(act.cardId ? { cardId: act.cardId } : {}),
                  ...(act.cardItemKey ? { cardItemKey: act.cardItemKey } : {}),
                  ...(act.suggestionId ? { suggestionId: act.suggestionId } : {}),
                  ...(act.actionKey ? { actionKey: act.actionKey } : {}),
                };
              }
            }
          }
        }
        if (autoDue.length > 0) {
          dueProjectIds = autoDue;
          projectOrigins = autoOrigins;
          selectedProjectIds = autoDue;
        } else if (fallbackProjectId) {
          selectedProjectIds = [fallbackProjectId];
        } else {
          selectedProjectIds = [];
        }
      }
      if (projectParamField && selectedProjectIds.length > 0) {
        values[projectParamField.name] = selectedProjectIds[0];
      }
      const groupIdSet = new Set(groupProjects.map((p) => p.id));
      const allInGroup =
        groupProjects.length > 0 &&
        selectedProjectIds.length > 0 &&
        selectedProjectIds.every((id) => groupIdSet.has(id));
      projectFilter = allInGroup || (groupProjects.length > 0 && selectedProjectIds.length === 0) ? 'group' : 'all';
    }

    const defaultAgent: AgentKind | undefined =
      pb.kind === 'cli_session'
        ? (pb.agent && (agents.length === 0 || agents.includes(pb.agent)) ? pb.agent : agents[0] ?? pb.agent)
        : undefined;
    setTriggerSheet({
      pb,
      ...(defaultAgent ? { agent: defaultAgent } : {}),
      values,
      ...(selectedProjectIds ? { selectedProjectIds } : {}),
      ...(projectFilter ? { projectFilter } : {}),
      perProjectAgents: {},
      showPerProjectAgent: false,
      ...(projectOrigins ? { projectOrigins } : {}),
      ...(dueProjectIds && dueProjectIds.length > 0 ? { dueProjectIds } : {}),
      ...(origin ? { origin } : {}),
      ...(typeof preset?.projectId === 'string' ? { originProjectId: preset.projectId } : {}),
      confirmed: pb.riskLevel !== 'write-local',
      forceOnLowQuota: false,
      idempotencyKey: `mob-pb-${newClientMsgId()}`,
    });
  };

  const handleCaptureSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = captureText.trim();
    if (!text) return;
    setBusyId('capture');
    try {
      if (captureMode === 'todo') {
        await mobilePost('/api/cockpit/todos', { title: text });
        setCaptureText('');
        onNotify('已加入今日待办');
      } else {
        const res = await mobilePost<{ message: string }>('/api/cockpit/ideas', { text });
        setCaptureText('');
        onNotify(res.message || '已记录闪念');
      }
    } catch (err) {
      onNotify((err as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleRefreshBrief = async (forceAi: boolean) => {
    setBusyId(forceAi ? 'brief-ai' : 'brief-sync');
    try {
      await mobilePost('/api/cockpit/briefing/refresh', { forceAi, refreshData: !forceAi });
      onNotify(forceAi ? 'AI 简报已更新' : '已刷新状态');
    } catch (err) {
      onNotify((err as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleTodo = async (todo: ButlerTodoItem) => {
    setBusyId(`todo:${todo.id}`);
    try {
      await mobilePatch(`/api/cockpit/todos/${encodeURIComponent(todo.id)}`, {
        status: todo.status === 'done' ? 'open' : 'done',
      });
    } catch (err) {
      onNotify((err as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleSnoozeTodo = async (todo: ButlerTodoItem) => {
    setBusyId(`todo:${todo.id}`);
    try {
      await mobilePatch(`/api/cockpit/todos/${encodeURIComponent(todo.id)}`, { status: 'snoozed' });
      onNotify('已推迟至明天');
    } catch (err) {
      onNotify((err as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleDeleteTodo = async (todo: ButlerTodoItem) => {
    setBusyId(`todo:${todo.id}`);
    try {
      await mobileDelete(`/api/cockpit/todos/${encodeURIComponent(todo.id)}`);
    } catch (err) {
      onNotify((err as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleSuggestionById = async (suggestionId: string, action: 'accept_todo' | 'dismiss') => {
    setBusyId(`sug:${suggestionId}`);
    try {
      await mobilePost(`/api/cockpit/suggestions/${encodeURIComponent(suggestionId)}/action`, { action });
      if (action === 'accept_todo') onNotify('已加入今日待办');
    } catch (err) {
      onNotify((err as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const submitTrigger = async () => {
    if (!triggerSheet) return;
    const {
      pb,
      agent,
      values,
      selectedProjectIds,
      perProjectAgents,
      projectOrigins,
      origin,
      originProjectId,
      confirmed,
      forceOnLowQuota,
      idempotencyKey,
    } = triggerSheet;
    const projectParamField = pb.paramsSchema.find((s) => s.type === 'projectId');
    const isMultiProjectCli = pb.kind === 'cli_session' && Boolean(projectParamField);
    const chosenIds = isMultiProjectCli ? (selectedProjectIds ?? []) : [];
    if (isMultiProjectCli && chosenIds.length === 0) {
      setTriggerSheet((cur) => (cur ? { ...cur, error: '请至少选择一个目标项目' } : null));
      return;
    }

    setBusyId(`pb:${pb.id}`);
    try {
      const baseParams: Record<string, unknown> = {};
      for (const s of pb.paramsSchema) {
        const v = values[s.name];
        if (s.type === 'number') baseParams[s.name] = Number(v);
        else if (s.type === 'boolean') baseParams[s.name] = Boolean(v);
        else if (v !== '' || s.required) baseParams[s.name] = String(v ?? '');
      }

      if (isMultiProjectCli && chosenIds.length >= 2 && projectParamField) {
        const items = chosenIds.map((pid) => {
          const itemOrigin =
            projectOrigins?.[pid] ??
            (origin && originProjectId === pid ? origin : { kind: 'launcher' as const });
          const itemAgent = perProjectAgents?.[pid] ?? agent;
          return {
            params: { ...baseParams, [projectParamField.name]: pid },
            ...(itemAgent ? { agent: itemAgent } : {}),
            origin: itemOrigin,
          };
        });
        const res = await mobilePost<CockpitBatchTriggerResponse>(
          `/api/cockpit/playbooks/${encodeURIComponent(pb.id)}/trigger-batch`,
          {
            items,
            ...(agent ? { agent } : {}),
            ...(pb.riskLevel === 'write-local' && confirmed ? { confirmed: true } : {}),
            ...(forceOnLowQuota ? { forceOnLowQuota: true } : {}),
          },
          { 'idempotency-key': idempotencyKey },
        );
        setTriggerSheet((cur) =>
          cur ? { ...cur, batchResult: res, error: undefined, quotaError: undefined } : null,
        );
        onNotify(
          `批量发车：已启动 ${res.startedCount} 个${res.skippedCount > 0 ? ` · 跳过 ${res.skippedCount}` : ''}${res.failedCount > 0 ? ` · 失败 ${res.failedCount}` : ''}`,
        );
        return;
      }

      const params = { ...baseParams };
      let effectiveAgent = agent;
      let effectiveOrigin = origin;
      if (isMultiProjectCli && chosenIds.length === 1 && projectParamField) {
        const onlyPid = chosenIds[0];
        params[projectParamField.name] = onlyPid;
        if (perProjectAgents?.[onlyPid]) effectiveAgent = perProjectAgents[onlyPid];
        if (projectOrigins?.[onlyPid]) {
          effectiveOrigin = projectOrigins[onlyPid];
        } else if (origin && originProjectId && onlyPid !== originProjectId) {
          effectiveOrigin = { kind: 'launcher' as const };
        }
      } else {
        const targetPid = typeof params.projectId === 'string' ? params.projectId : undefined;
        effectiveOrigin =
          origin && originProjectId && targetPid && targetPid !== originProjectId
            ? { kind: 'launcher' as const }
            : origin;
      }

      await mobilePost(
        `/api/cockpit/playbooks/${encodeURIComponent(pb.id)}/trigger`,
        {
          params,
          ...(pb.kind === 'cli_session' && effectiveAgent ? { agent: effectiveAgent } : {}),
          ...(effectiveOrigin ? { origin: effectiveOrigin } : {}),
          ...(pb.riskLevel === 'write-local' && confirmed ? { confirmed: true } : {}),
          ...(forceOnLowQuota ? { forceOnLowQuota: true } : {}),
        },
        { 'idempotency-key': idempotencyKey },
      );
      setTriggerSheet(null);
      onNotify(`已发车：${pb.name}${pb.kind === 'cli_session' && effectiveAgent ? ` (${effectiveAgent})` : ''}`);
    } catch (e) {
      const err = e as Error & { code?: string };
      if (err.code === 'quota-low') {
        setTriggerSheet((cur) => (cur ? { ...cur, quotaError: err.message, error: undefined } : null));
      } else {
        setTriggerSheet((cur) => (cur ? { ...cur, error: err.message } : null));
      }
    } finally {
      setBusyId(null);
    }
  };

  const submitApproval = async () => {
    if (!confirmApproval) return;
    const { apr, decision } = confirmApproval;
    if (!apr.nonce) {
      onNotify('审批凭证已失效，请下拉刷新');
      setConfirmApproval(null);
      return;
    }
    setBusyId(`apr:${apr.approvalId}`);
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
        { 'idempotency-key': `mob-apr-${newClientMsgId()}` },
      );
      setConfirmApproval(null);
      onNotify(decision === 'approve' ? '已批准并启动收尾脚本' : '已拒绝该审批');
    } catch (e) {
      onNotify((e as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleCatchup = async (scheduleId: string, missedSlotKey: string) => {
    setBusyId(`catchup:${scheduleId}`);
    try {
      await mobilePost(
        `/api/cockpit/schedules/${encodeURIComponent(scheduleId)}/catchup`,
        { missedSlotKey },
        { 'idempotency-key': `mob-cu-${newClientMsgId()}` },
      );
      onNotify('已触发补跑');
    } catch (e) {
      onNotify((e as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="mob-cockpit" data-testid="mobile-cockpit">
      {cockpit.configError && <div className="mob-cockpit-banner is-warn">{cockpit.configError}</div>}

      {/* 1. Calm Morning Brief */}
      <section className="mob-butler-brief" data-testid="mobile-butler-brief">
        <div className="mob-butler-brief-head">
          <strong>{cockpit.briefing.greeting}</strong>
          <div className="mob-butler-brief-btns">
            {cockpit.briefingAiEnabled && (
              <button
                type="button"
                className="mob-butler-chip-btn"
                disabled={busyId !== null || cockpit.briefingGenerating}
                onClick={() => void handleRefreshBrief(true)}
              >
                {busyId === 'brief-ai' || cockpit.briefingGenerating ? 'AI中…' : 'AI简报'}
              </button>
            )}
            <button
              type="button"
              className="mob-butler-chip-btn"
              disabled={busyId !== null}
              onClick={() => void handleRefreshBrief(false)}
            >
              刷新
            </button>
          </div>
        </div>
        <div className="mob-butler-headline">{cockpit.briefing.headline}</div>
        {cockpit.briefing.paragraphs.map((p, idx) => (
          <p key={idx} className="mob-butler-para">{p}</p>
        ))}
        {restricted && (
          <div className="mob-butler-safe-note">安全模式 · 仅开放记待办/闪念、审批与白名单发车</div>
        )}
      </section>

      {/* 2. Quick Capture Bar (Todo / Idea — safe in mobile cockpit mode!) */}
      <form className="mob-capture-bar" data-testid="mobile-capture-bar" onSubmit={(e) => void handleCaptureSubmit(e)}>
        <button
          type="button"
          className="mob-capture-mode"
          onClick={() => setCaptureMode((m) => (m === 'todo' ? 'idea' : 'todo'))}
        >
          {captureMode === 'todo' ? '待办' : '闪念'}
        </button>
        <input
          type="text"
          className="mob-capture-input"
          value={captureText}
          onChange={(e) => setCaptureText(e.target.value)}
          placeholder={captureMode === 'todo' ? '记一条今日待办…' : '随手记一条闪念…'}
          maxLength={500}
        />
        <button
          type="submit"
          className="mob-capture-send"
          disabled={busyId === 'capture' || !captureText.trim()}
        >
          {captureMode === 'todo' ? '加' : '记'}
        </button>
      </form>

      {/* 3. Pending Approvals */}
      {cockpit.pendingApprovals.length > 0 && (
        <section className="mob-cockpit-block">
          <div className="mob-cockpit-sec-title">待审批 ({cockpit.pendingApprovals.length})</div>
          {cockpit.pendingApprovals.map((apr) => (
            <div key={apr.approvalId} className="mob-cockpit-card is-approval" data-testid={`mobile-approval-${apr.approvalId}`}>
              <div className="mob-cockpit-card-head">
                <strong>{apr.title}</strong>
                <span className="mob-pill is-warn">{fmtCountdown(apr.expiresAt, now)}</span>
              </div>
              <p className="mob-cockpit-summary">{apr.summary}</p>
              <div className="mob-cockpit-meta">
                <span>SHA {apr.contentSha256.slice(0, 10)}</span>
                <span>{apr.artifacts.length} 文件</span>
              </div>
              {apr.artifacts[0]?.previewText && (
                <pre className="mob-cockpit-pre">{apr.artifacts[0].previewText.slice(0, 260)}</pre>
              )}
              {apr.allowMobileApprove ? (
                <div className="mob-cockpit-actions">
                  <button
                    type="button"
                    className="mob-btn is-primary"
                    disabled={busyId === `apr:${apr.approvalId}`}
                    onClick={() => setConfirmApproval({ apr, decision: 'approve' })}
                  >
                    通过
                  </button>
                  <button
                    type="button"
                    className="mob-btn is-danger"
                    disabled={busyId === `apr:${apr.approvalId}`}
                    onClick={() => setConfirmApproval({ apr, decision: 'reject' })}
                  >
                    拒绝
                  </button>
                </div>
              ) : (
                <div className="mob-sub">仅限桌面端审批</div>
              )}
            </div>
          ))}
        </section>
      )}

      {/* 4. Missed Schedules */}
      {missed.length > 0 && (
        <section className="mob-cockpit-block">
          <div className="mob-cockpit-sec-title">已错过计划 ({missed.length})</div>
          {missed.map((s) => (
            <div key={s.id} className="mob-cockpit-card is-warn">
              <div className="mob-cockpit-card-head">
                <strong>{s.name}</strong>
                <span className="mob-sub">错过 {s.missed!.missedCount} 次</span>
              </div>
              <div className="mob-cockpit-actions">
                <button
                  type="button"
                  className="mob-btn is-primary"
                  disabled={busyId === `catchup:${s.id}`}
                  onClick={() => void handleCatchup(s.id, s.missed!.latestSlotKey)}
                >
                  一键补跑最新
                </button>
              </div>
            </div>
          ))}
        </section>
      )}

      {/* 5. Theme Accordion (Server-derived single source of truth) */}
      {lanes.length > 0 && (
        <section className="mob-cockpit-block" data-testid="mobile-lanes">
          <div className="mob-cockpit-sec-title">按主题推进</div>
          {lanes.map((lane) => {
            const isOpen = laneOpenMap[lane.groupId] !== undefined ? laneOpenMap[lane.groupId]! : !lane.collapsedByDefault;
            const laneBatchGroups = new Map<
              string,
              { playbook: CockpitPlaybookView; projectIds: string[]; projectOrigins: Record<string, CockpitRunOrigin> }
            >();
            for (const act of lane.actions) {
              if (act.liveState !== 'idle' || !act.playbookId || !act.projectId) continue;
              const pb = playbooksById.get(act.playbookId);
              if (!pb || pb.kind !== 'cli_session' || !pb.paramsSchema.some((s) => s.type === 'projectId')) continue;
              let bucket = laneBatchGroups.get(pb.id);
              if (!bucket) {
                bucket = { playbook: pb, projectIds: [], projectOrigins: {} };
                laneBatchGroups.set(pb.id, bucket);
              }
              if (!bucket.projectIds.includes(act.projectId)) {
                bucket.projectIds.push(act.projectId);
                bucket.projectOrigins[act.projectId] = {
                  kind: act.kind === 'todo' ? 'todo' : act.kind === 'routine' ? 'routine' : 'suggestion',
                  ...(act.todoId ? { todoId: act.todoId } : {}),
                  ...(act.cardId ? { cardId: act.cardId } : {}),
                  ...(act.cardItemKey ? { cardItemKey: act.cardItemKey } : {}),
                  ...(act.suggestionId ? { suggestionId: act.suggestionId } : {}),
                  ...(act.actionKey ? { actionKey: act.actionKey } : {}),
                };
              }
            }
            let laneBatch:
              | { playbook: CockpitPlaybookView; projectIds: string[]; projectOrigins: Record<string, CockpitRunOrigin> }
              | undefined;
            for (const g of laneBatchGroups.values()) {
              if (g.projectIds.length >= 2 && (!laneBatch || g.projectIds.length > laneBatch.projectIds.length)) {
                laneBatch = g;
              }
            }
            return (
              <div key={lane.groupId} className="mob-lane-card" data-testid={`mobile-lane-${lane.groupId}`}>
                <button
                  type="button"
                  className="mob-lane-head"
                  onClick={() => setLaneOpenMap((prev) => ({ ...prev, [lane.groupId]: !isOpen }))}
                >
                  <div className="mob-lane-head-main">
                    <span className="mob-lane-chev">{isOpen ? '▾' : '▸'}</span>
                    <strong>{lane.name}</strong>
                    <span className="mob-sub">{lane.summary}</span>
                  </div>
                  {(lane.counts.running > 0 || lane.counts.needsYou > 0) && (
                    <span className="mob-pill">{lane.counts.needsYou > 0 ? `需介入 ${lane.counts.needsYou}` : `进行中 ${lane.counts.running}`}</span>
                  )}
                </button>

                {isOpen && (
                  <div className="mob-lane-body">
                    {laneBatch && (
                      <button
                        type="button"
                        className="mob-btn is-primary mob-batch-btn"
                        data-testid={`mobile-lane-batch-${lane.groupId}`}
                        onClick={() =>
                          openTrigger(laneBatch.playbook, undefined, undefined, {
                            projectIds: laneBatch.projectIds,
                            dueProjectIds: laneBatch.projectIds,
                            projectOrigins: laneBatch.projectOrigins,
                          })
                        }
                      >
                        一键批量发车（{laneBatch.projectIds.length} 站待开局）
                      </button>
                    )}
                    {lane.pulseCards.map((c) => (
                      <div key={`${c.sourceKind}:${c.sourceId}:${c.id}`} className="mob-lane-pulse">
                        <div className="mob-cockpit-card-head">
                          <strong>{c.title}</strong>
                          <span className="mob-sub">{c.sourceName}</span>
                        </div>
                        <p className="mob-cockpit-summary">{c.summary}</p>
                        {c.metrics && c.metrics.length > 0 && (
                          <div className="mob-cockpit-metrics">
                            {c.metrics.slice(0, 3).map((m, i) => (
                              <span key={i} className="mob-pill is-muted">{m.label} {m.value}</span>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}

                    {lane.actions.length > 0 && (
                      <div className="mob-todo-card">
                        {lane.actions.map((act) => {
                          const todo = act.todoId ? todosById.get(act.todoId) : undefined;
                          const pb = act.playbookId ? playbooksById.get(act.playbookId) : undefined;
                          const canLaunch =
                            pb &&
                            act.liveState !== 'running' &&
                            act.liveState !== 'needs_you' &&
                            act.liveState !== 'review' &&
                            act.liveState !== 'done';
                          return (
                            <div key={act.id} className="mob-todo-row">
                              {act.kind === 'todo' && todo ? (
                                <button
                                  type="button"
                                  className="mob-todo-check"
                                  aria-label={`完成 ${act.title}`}
                                  disabled={busyId === `todo:${todo.id}`}
                                  onClick={() => void handleToggleTodo(todo)}
                                >
                                  <span className="mob-todo-circle" />
                                </button>
                              ) : (
                                <span className={`mob-lane-dot is-${act.liveState}`} aria-hidden="true" />
                              )}
                              <div className="mob-todo-body">
                                <div className="mob-todo-title">
                                  {act.title}
                                  {act.liveBadge && <span className="mob-pill is-muted mob-inline-pill">{act.liveBadge}</span>}
                                </div>
                                {(act.note || act.subtitle) && (
                                  <div className="mob-todo-note">{act.note || act.subtitle}</div>
                                )}
                              </div>
                              {canLaunch && (
                                <button
                                  type="button"
                                  className="mob-todo-act is-accent"
                                  onClick={() =>
                                    openTrigger(
                                      pb,
                                      act.projectId ? { projectId: act.projectId } : undefined,
                                      {
                                        kind: act.kind === 'todo' ? 'todo' : act.kind === 'routine' ? 'routine' : 'suggestion',
                                        ...(act.todoId ? { todoId: act.todoId } : {}),
                                        ...(act.cardId ? { cardId: act.cardId } : {}),
                                        ...(act.cardItemKey ? { cardItemKey: act.cardItemKey } : {}),
                                        ...(act.suggestionId ? { suggestionId: act.suggestionId } : {}),
                                        ...(act.actionKey ? { actionKey: act.actionKey } : {}),
                                      },
                                    )
                                  }
                                >
                                  发车
                                </button>
                              )}
                              {act.kind === 'suggestion' && act.suggestionId && (
                                <button
                                  type="button"
                                  className="mob-todo-act"
                                  disabled={busyId === `sug:${act.suggestionId}`}
                                  onClick={() => void handleSuggestionById(act.suggestionId!, 'accept_todo')}
                                >
                                  采纳
                                </button>
                              )}
                              {act.kind === 'todo' && todo && (
                                <button
                                  type="button"
                                  className="mob-todo-act is-muted"
                                  onClick={() => void handleDeleteTodo(todo)}
                                >
                                  删
                                </button>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {lane.actions.length === 0 && lane.pulseCards.length === 0 && (
                      <div className="mob-sub">该主题今天安静，暂无待推进事项。</div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </section>
      )}

      {/* 6. Personal Unassigned Todos */}
      {personalActions.length > 0 && (
        <section className="mob-cockpit-block">
          <div className="mob-cockpit-sec-title">个人待办 ({personalActions.length})</div>
          <div className="mob-todo-card">
            {personalActions.map((act) => {
              const todo = act.todoId ? todosById.get(act.todoId) : undefined;
              const pb = act.playbookId ? playbooksById.get(act.playbookId) : undefined;
              return (
                <div key={act.id} className="mob-todo-row">
                  {todo && (
                    <button
                      type="button"
                      className="mob-todo-check"
                      aria-label={`完成 ${act.title}`}
                      disabled={busyId === `todo:${todo.id}`}
                      onClick={() => void handleToggleTodo(todo)}
                    >
                      <span className="mob-todo-circle" />
                    </button>
                  )}
                  <div className="mob-todo-body">
                    <div className="mob-todo-title">
                      {act.title}
                      {act.liveBadge && <span className="mob-pill is-muted mob-inline-pill">{act.liveBadge}</span>}
                    </div>
                    {(act.note || act.subtitle) && <div className="mob-todo-note">{act.note || act.subtitle}</div>}
                  </div>
                  {pb && act.liveState === 'idle' && (
                    <button
                      type="button"
                      className="mob-todo-act is-accent"
                      onClick={() =>
                        openTrigger(pb, act.projectId ? { projectId: act.projectId } : undefined, {
                          kind: 'todo',
                          ...(act.todoId ? { todoId: act.todoId } : {}),
                          ...(act.actionKey ? { actionKey: act.actionKey } : {}),
                        })
                      }
                    >
                      发车
                    </button>
                  )}
                  {todo && (
                    <>
                      <button type="button" className="mob-todo-act" onClick={() => void handleSnoozeTodo(todo)}>
                        明天
                      </button>
                      <button type="button" className="mob-todo-act is-muted" onClick={() => void handleDeleteTodo(todo)}>
                        删
                      </button>
                    </>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* 7. Collapsible Whitelisted Playbooks Catalog */}
      {cockpit.playbooks.length > 0 && (
        <section className="mob-cockpit-block">
          <button
            type="button"
            className="mob-lane-toggle-bar"
            onClick={() => setShowAllPlaybooks((v) => !v)}
          >
            <span>白名单发车目录 ({cockpit.playbooks.length})</span>
            <span>{showAllPlaybooks ? '收起' : '展开'}</span>
          </button>
          {showAllPlaybooks && (
            <div className="mob-cockpit-pb-list">
              {cockpit.playbooks.map((pb) => (
                <button
                  key={pb.id}
                  type="button"
                  className="mob-btn mob-cockpit-pb-btn"
                  data-testid={`mobile-playbook-${pb.id}`}
                  onClick={() => openTrigger(pb, undefined, { kind: 'launcher' })}
                >
                  <span>{pb.name}</span>
                  <span className="mob-sub">{pb.kind === 'cli_session' ? pb.agent : pb.riskLevel}</span>
                </button>
              ))}
            </div>
          )}
        </section>
      )}

      {/* 2-Step Approval Confirmation Sheet */}
      {confirmApproval && (
        <div className="mob-cockpit-sheet-backdrop" onClick={() => setConfirmApproval(null)}>
          <div className="mob-cockpit-sheet" onClick={(e) => e.stopPropagation()}>
            <h3>{confirmApproval.decision === 'approve' ? '确认通过审批？' : '确认拒绝审批？'}</h3>
            <p className="mob-cockpit-summary">{confirmApproval.apr.title}</p>
            <div className="mob-cockpit-meta">
              <span>版本 v{confirmApproval.apr.version}</span>
              <span>SHA {confirmApproval.apr.contentSha256.slice(0, 12)}</span>
            </div>
            <div className="mob-cockpit-actions">
              <button type="button" className="mob-btn" onClick={() => setConfirmApproval(null)}>取消</button>
              <button
                type="button"
                className={`mob-btn ${confirmApproval.decision === 'approve' ? 'is-primary' : 'is-danger'}`}
                disabled={busyId !== null}
                onClick={() => void submitApproval()}
              >
                {confirmApproval.decision === 'approve' ? '确认通过并执行' : '确认拒绝'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Playbook Trigger Sheet */}
      {triggerSheet && (() => {
        const pb = triggerSheet.pb;
        const projectParamField = pb.paramsSchema.find((s) => s.type === 'projectId');
        const isMultiProjectCli = pb.kind === 'cli_session' && Boolean(projectParamField);
        const selectedIds = triggerSheet.selectedProjectIds ?? [];
        const selectedSet = new Set(selectedIds);
        const dueSet = new Set(triggerSheet.dueProjectIds ?? []);
        const groupProjects = pb.groupId
          ? projects.filter((p) => cockpit.projectLinks[p.id]?.groupId === pb.groupId)
          : [];
        const projectFilter = triggerSheet.projectFilter ?? (groupProjects.length > 0 ? 'group' : 'all');
        const visibleProjects = projectFilter === 'group' && groupProjects.length > 0 ? groupProjects : projects;
        const availableAgents =
          agents.length > 0
            ? agents
            : ([triggerSheet.agent ?? pb.agent].filter(Boolean) as AgentKind[]);
        const defaultAgent = triggerSheet.agent ?? pb.agent;
        const toggleProject = (pid: string) => {
          setTriggerSheet((c) => {
            if (!c) return null;
            const prev = c.selectedProjectIds ?? [];
            const next = prev.includes(pid) ? prev.filter((id) => id !== pid) : [...prev, pid];
            return {
              ...c,
              selectedProjectIds: next,
              values: projectParamField ? { ...c.values, [projectParamField.name]: next[0] ?? '' } : c.values,
              error: undefined,
              idempotencyKey: `mob-pb-${newClientMsgId()}`,
            };
          });
        };
        const setSelection = (nextIds: string[]) => {
          setTriggerSheet((c) => {
            if (!c) return null;
            const unique = [...new Set(nextIds)];
            return {
              ...c,
              selectedProjectIds: unique,
              values: projectParamField ? { ...c.values, [projectParamField.name]: unique[0] ?? '' } : c.values,
              error: undefined,
              idempotencyKey: `mob-pb-${newClientMsgId()}`,
            };
          });
        };

        return (
        <div className="mob-cockpit-sheet-backdrop" onClick={() => setTriggerSheet(null)}>
          <div className="mob-cockpit-sheet" onClick={(e) => e.stopPropagation()}>
            <h3>{pb.name}</h3>
            {pb.description && <p className="mob-cockpit-summary">{pb.description}</p>}

            {triggerSheet.batchResult ? (
              <div className="mob-batch-result" data-testid="mobile-batch-result">
                <div className="mob-cockpit-metrics">
                  <span className="mob-pill">已启动 {triggerSheet.batchResult.startedCount}</span>
                  {triggerSheet.batchResult.skippedCount > 0 && (
                    <span className="mob-pill is-muted">已跳过 {triggerSheet.batchResult.skippedCount}</span>
                  )}
                  {triggerSheet.batchResult.failedCount > 0 && (
                    <span className="mob-pill is-muted">失败 {triggerSheet.batchResult.failedCount}</span>
                  )}
                </div>
                <div className="mob-batch-result-list">
                  {triggerSheet.batchResult.results.map((item) => (
                    <div key={item.projectId} className="mob-batch-result-row">
                      <div>
                        <strong>{item.projectName}</strong>
                        <span className="mob-pill is-muted mob-inline-pill">{item.agent}</span>
                      </div>
                      <span className="mob-sub">
                        {item.status === 'started' ? '已启动' : item.status === 'skipped' ? '运行中已跳过' : item.message || '失败'}
                      </span>
                    </div>
                  ))}
                </div>
                <div className="mob-cockpit-actions">
                  <button type="button" className="mob-btn is-primary" onClick={() => setTriggerSheet(null)}>
                    完成
                  </button>
                </div>
              </div>
            ) : (
            <>
            {pb.kind === 'cli_session' && (
              <label className="mob-cockpit-field">
                <span>{selectedIds.length >= 2 ? '默认执行 Agent *' : '执行 Agent *'}</span>
                <select
                  data-testid="mobile-agent-select"
                  value={defaultAgent ?? ''}
                  onChange={(e) =>
                    setTriggerSheet((c) =>
                      c
                        ? {
                            ...c,
                            agent: e.target.value as AgentKind,
                            quotaError: undefined,
                            forceOnLowQuota: false,
                            idempotencyKey: `mob-pb-${newClientMsgId()}`,
                          }
                        : null,
                    )
                  }
                >
                  {availableAgents.map((ag) => (
                    <option key={ag} value={ag}>{ag}</option>
                  ))}
                </select>
              </label>
            )}
            {pb.paramsSchema.map((s) => {
              if (s.type === 'projectId' && isMultiProjectCli) {
                return (
                  <div key={s.name} className="mob-cockpit-field" data-testid="mobile-project-picker">
                    <div className="mob-proj-head">
                      <span>{s.label}{s.required ? ' *' : ''}（已选 {selectedIds.length}）</span>
                      <div className="mob-proj-tools">
                        {groupProjects.length > 0 && (
                          <>
                            <button
                              type="button"
                              className={`mob-proj-pill ${projectFilter === 'group' ? 'on' : ''}`}
                              onClick={() => setTriggerSheet((c) => (c ? { ...c, projectFilter: 'group' } : null))}
                            >
                              本赛道
                            </button>
                            <button
                              type="button"
                              className={`mob-proj-pill ${projectFilter === 'all' ? 'on' : ''}`}
                              onClick={() => setTriggerSheet((c) => (c ? { ...c, projectFilter: 'all' } : null))}
                            >
                              全部
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          className="mob-proj-pill"
                          onClick={() => setSelection(visibleProjects.map((p) => p.id))}
                        >
                          全选
                        </button>
                        <button
                          type="button"
                          className="mob-proj-pill"
                          onClick={() => setSelection([])}
                        >
                          清空
                        </button>
                      </div>
                    </div>
                    <div className="mob-proj-list">
                      {visibleProjects.map((p) => {
                        const checked = selectedSet.has(p.id);
                        const overrideAgent = triggerSheet.perProjectAgents?.[p.id];
                        return (
                          <div key={p.id} className={`mob-proj-row ${checked ? 'is-checked' : ''}`}>
                            <label className="mob-proj-check">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => toggleProject(p.id)}
                              />
                              <span>{p.name}</span>
                              {dueSet.has(p.id) && <span className="mob-pill is-muted mob-inline-pill">待开局</span>}
                            </label>
                            {checked && triggerSheet.showPerProjectAgent && availableAgents.length > 1 && (
                              <select
                                className="mob-proj-agent-sel"
                                value={overrideAgent ?? ''}
                                onChange={(e) => {
                                  const val = e.target.value as AgentKind | '';
                                  setTriggerSheet((c) => {
                                    if (!c) return null;
                                    const nextMap = { ...(c.perProjectAgents ?? {}) };
                                    if (val) nextMap[p.id] = val;
                                    else delete nextMap[p.id];
                                    return {
                                      ...c,
                                      perProjectAgents: nextMap,
                                      quotaError: undefined,
                                      forceOnLowQuota: false,
                                      idempotencyKey: `mob-pb-${newClientMsgId()}`,
                                    };
                                  });
                                }}
                              >
                                <option value="">默认 ({defaultAgent})</option>
                                {availableAgents.map((ag) => (
                                  <option key={ag} value={ag}>{ag}</option>
                                ))}
                              </select>
                            )}
                          </div>
                        );
                      })}
                    </div>
                    {selectedIds.length >= 2 && availableAgents.length > 1 && (
                      <button
                        type="button"
                        className={`mob-proj-pill ${triggerSheet.showPerProjectAgent ? 'on' : ''}`}
                        onClick={() =>
                          setTriggerSheet((c) => (c ? { ...c, showPerProjectAgent: !c.showPerProjectAgent } : null))
                        }
                      >
                        {triggerSheet.showPerProjectAgent ? '收起按站分派 Agent' : '按项目单独指定 Agent'}
                      </button>
                    )}
                  </div>
                );
              }
              return (
                <label key={s.name} className="mob-cockpit-field">
                  <span>{s.label}{s.required ? ' *' : ''}</span>
                  {s.type === 'projectId' ? (
                    <select
                      value={String(triggerSheet.values[s.name] ?? '')}
                      onChange={(e) => setTriggerSheet((c) => (c ? { ...c, values: { ...c.values, [s.name]: e.target.value } } : null))}
                    >
                      {projects.map((p) => (
                        <option key={p.id} value={p.id}>{p.name}</option>
                      ))}
                    </select>
                  ) : s.enum && s.enum.length > 0 ? (
                    <select
                      value={String(triggerSheet.values[s.name] ?? '')}
                      onChange={(e) => setTriggerSheet((c) => (c ? { ...c, values: { ...c.values, [s.name]: e.target.value } } : null))}
                    >
                      {s.enum.map((opt) => (
                        <option key={opt} value={opt}>{opt}</option>
                      ))}
                    </select>
                  ) : (
                    <input
                      type={s.type === 'number' ? 'number' : 'text'}
                      value={String(triggerSheet.values[s.name] ?? '')}
                      onChange={(e) => setTriggerSheet((c) => (c ? { ...c, values: { ...c.values, [s.name]: e.target.value } } : null))}
                    />
                  )}
                </label>
              );
            })}
            {pb.riskLevel === 'write-local' && (
              <div className="mob-cockpit-banner is-warn">
                <div>
                  {isMultiProjectCli && selectedIds.length >= 2
                    ? `将修改已选 ${selectedIds.length} 个项目的本地工作区，请先确认。`
                    : '该剧本会修改本地工作区，请先确认。'}
                </div>
                <label style={{ display: 'flex', gap: '0.4rem', marginTop: '0.35rem', alignItems: 'center' }}>
                  <input
                    type="checkbox"
                    checked={triggerSheet.confirmed}
                    onChange={(e) =>
                      setTriggerSheet((c) =>
                        c ? { ...c, confirmed: e.target.checked, idempotencyKey: `mob-pb-${newClientMsgId()}` } : null,
                      )
                    }
                  />
                  <span>确认参数无误并允许本地写入</span>
                </label>
              </div>
            )}
            {triggerSheet.quotaError && (
              <div className="mob-cockpit-banner is-warn">
                <div>{triggerSheet.quotaError}</div>
                <label style={{ display: 'flex', gap: '0.4rem', marginTop: '0.35rem', alignItems: 'center' }}>
                  <input
                    type="checkbox"
                    checked={triggerSheet.forceOnLowQuota}
                    onChange={(e) =>
                      setTriggerSheet((c) =>
                        c ? { ...c, forceOnLowQuota: e.target.checked, idempotencyKey: `mob-pb-${newClientMsgId()}` } : null,
                      )
                    }
                  />
                  <span>坚持启动（不自动换模）</span>
                </label>
              </div>
            )}
            {triggerSheet.error && <div className="mob-cockpit-banner is-warn">{triggerSheet.error}</div>}
            <div className="mob-cockpit-actions">
              <button type="button" className="mob-btn" onClick={() => setTriggerSheet(null)}>取消</button>
              <button
                type="button"
                className="mob-btn is-primary"
                disabled={
                  busyId !== null ||
                  (isMultiProjectCli && selectedIds.length === 0) ||
                  (pb.riskLevel === 'write-local' && !triggerSheet.confirmed) ||
                  (Boolean(triggerSheet.quotaError) && !triggerSheet.forceOnLowQuota)
                }
                onClick={() => void submitTrigger()}
              >
                {busyId !== null
                  ? '发车中…'
                  : isMultiProjectCli && selectedIds.length >= 2
                    ? `批量发车 (${selectedIds.length})`
                    : '确认发车'}
              </button>
            </div>
            </>
            )}
          </div>
        </div>
        );
      })()}
    </div>
  );
}
