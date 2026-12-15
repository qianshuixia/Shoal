import crypto from 'node:crypto';
import type {
  AgentKind,
  CockpitApprovalView,
  CockpitAuditEntry,
  CockpitCardInput,
  CockpitCardView,
  CockpitConnectorStatusView,
  CockpitPlaybookView,
  CockpitQuotaPoolView,
  CockpitRunView,
  CockpitSnapshot,
  Project,
  QuotaInfo,
  QuotaWindow,
  SessionInfo,
  Task,
} from '../shared/protocol.ts';
import { readCodexUserDeveloperInstructions } from './agents.ts';
import {
  CockpitConfigError,
  buildProjectGrouping,
  loadCockpitConfig,
  loadCompiledMemoryForProject,
  toPlaybookView,
  validatePlaybookParams,
  type CockpitPlaybookConfig,
  type LoadedCockpitConfig,
  type LoadedCompiledMemory,
} from './cockpitConfig.ts';
import { CockpitConnectorManager } from './cockpitConnectors.ts';
import { CockpitLockError, CockpitLockManager, type ActiveSessionRef } from './cockpitLock.ts';
import {
  CockpitRunError,
  CockpitRunManager,
  toApprovalView,
  toRunView,
  type CockpitApprovalRecord,
  type CockpitRunRecord,
} from './cockpitRuns.ts';
import { CockpitScheduler } from './cockpitScheduler.ts';

const QUOTA_STALE_MS = 30 * 60_000;
const QUOTA_WARN_PCT = 80;

// ---- Quota pool aggregation (read-only from quota.json; NEVER auto-switches CLI) ----

export function buildQuotaPoolsView(
  quotaAll: Partial<Record<AgentKind, QuotaInfo>>,
  now = Date.now(),
): CockpitQuotaPoolView[] {
  const out: CockpitQuotaPoolView[] = [];
  for (const [agent, info] of Object.entries(quotaAll)) {
    if (!info || !Array.isArray(info.windows) || info.windows.length === 0) continue;
    const byPool = new Map<string, { poolLabel: string; windows: QuotaWindow[] }>();
    for (const w of info.windows) {
      const pool = w.pool || agent;
      const poolLabel = w.poolLabel || pool;
      let bucket = byPool.get(pool);
      if (!bucket) {
        bucket = { poolLabel, windows: [] };
        byPool.set(pool, bucket);
      }
      bucket.windows.push(w);
    }
    const stale = now - info.at > QUOTA_STALE_MS;
    for (const [pool, bucket] of byPool) {
      const live = bucket.windows.filter(w => w.resetsAt > now);
      const expired = live.length === 0;
      const source = expired ? bucket.windows : live;
      // Worst-case (highest usedPercent) among all unexpired windows in this pool
      let peak = source[0];
      for (const w of source) {
        if (w.usedPercent > peak.usedPercent) peak = w;
      }
      const usedPercent = expired ? 0 : Math.round(peak.usedPercent * 100) / 100;
      const remainingPercent = Math.max(0, Math.round((100 - usedPercent) * 100) / 100);
      const status: CockpitQuotaPoolView['status'] =
        usedPercent >= 95 ? 'depleted' : usedPercent >= QUOTA_WARN_PCT ? 'warn' : 'ok';
      out.push({
        agent,
        pool,
        poolLabel: bucket.poolLabel,
        usedPercent,
        remainingPercent,
        resetsAt: peak.resetsAt,
        sampledAt: info.at,
        expired,
        stale,
        status,
        windows: bucket.windows,
      });
    }
  }
  return out;
}

// ---- Positive field-whitelist mobile projection (zero ...spread on server records) ----

const GENERIC_ABS_PATH_RE =
  /(?:[A-Za-z]:\\[^\s"'<>|]+|\/(?:Users|home|var|tmp|etc|opt|mnt|Volumes|private|root|srv|usr)\/[^\s"'<>|]+)/g;

function scrubMobileText(text: string | undefined, scrubber?: (s: string) => string): string | undefined {
  if (!text) return undefined;
  const first = scrubber ? scrubber(text) : text;
  return first.replace(GENERIC_ABS_PATH_RE, '[path]');
}

function scrubCardForMobile(c: CockpitCardInput, scrubber?: (s: string) => string): CockpitCardInput {
  return {
    id: c.id,
    title: scrubMobileText(c.title, scrubber) ?? '',
    summary: scrubMobileText(c.summary, scrubber) ?? '',
    ...(c.severity ? { severity: c.severity } : {}),
    ...(c.groupId ? { groupId: c.groupId } : {}),
    ...(c.projectKey ? { projectKey: c.projectKey } : {}),
    ...(c.metrics
      ? {
          metrics: c.metrics.map(m => ({
            label: scrubMobileText(m.label, scrubber) ?? '',
            value: scrubMobileText(m.value, scrubber) ?? '',
            ...(m.tone ? { tone: m.tone } : {}),
          })),
        }
      : {}),
    ...(c.items
      ? {
          items: c.items.map(it => ({
            title: scrubMobileText(it.title, scrubber) ?? '',
            ...(it.subtitle ? { subtitle: scrubMobileText(it.subtitle, scrubber) } : {}),
            ...(it.badge ? { badge: scrubMobileText(it.badge, scrubber) } : {}),
            ...(it.tone ? { tone: it.tone } : {}),
          })),
        }
      : {}),
    ...(c.suggestedPlaybook
      ? {
          suggestedPlaybook: {
            playbookId: c.suggestedPlaybook.playbookId,
            label: scrubMobileText(c.suggestedPlaybook.label, scrubber) ?? '',
            ...(c.suggestedPlaybook.params ? { params: c.suggestedPlaybook.params } : {}),
          },
        }
      : {}),
    ...(c.updatedAt !== undefined ? { updatedAt: c.updatedAt } : {}),
  };
}

export function projectApprovalForMobile(
  a: CockpitApprovalView | CockpitApprovalRecord,
  scrubber?: (s: string) => string,
): CockpitApprovalView {
  return {
    approvalId: a.approvalId,
    runId: a.runId,
    version: a.version,
    status: a.status,
    riskLevel: a.riskLevel,
    allowMobileApprove: a.allowMobileApprove,
    title: scrubMobileText(a.title, scrubber) ?? '',
    summary: scrubMobileText(a.summary, scrubber) ?? '',
    ...(a.targetLabel ? { targetLabel: scrubMobileText(a.targetLabel, scrubber) } : {}),
    artifacts: a.artifacts.map(art => ({
      id: art.id,
      label: scrubMobileText(art.label, scrubber) ?? '',
      relPath: art.relPath,
      sha256: art.sha256,
      sizeBytes: art.sizeBytes,
      previewText: scrubMobileText(art.previewText, scrubber) ?? '',
    })),
    contentSha256: a.contentSha256,
    ...(a.status === 'pending' && a.allowMobileApprove && a.nonce ? { nonce: a.nonce } : {}),
    createdAt: a.createdAt,
    expiresAt: a.expiresAt,
    ...(a.decidedAt !== undefined ? { decidedAt: a.decidedAt } : {}),
    ...(a.decidedBy ? { decidedBy: a.decidedBy } : {}),
    ...(a.decisionNote ? { decisionNote: scrubMobileText(a.decisionNote, scrubber) } : {}),
    ...(a.invalidReason ? { invalidReason: scrubMobileText(a.invalidReason, scrubber) } : {}),
  };
}

const PUBLIC_ERROR_MESSAGES: Record<string, string> = {
  timeout: '脚本执行超时已中止',
  'nonzero-exit': '脚本执行返回异常退出码',
  'spawn-failed': '脚本启动失败',
  'spawn-error': '脚本进程执行出错',
  'process-tree-not-exited': '子进程树未能确认退出，锁已保持污染状态',
  'aborted_before_spawn': '服务重启前尚未启动，可重新发车或补跑',
  'restarted_while_locked': '服务在运行结束前重启，请在桌面端核查并释放锁',
  'restarted_while_running': '服务在运行结束前重启，结果未知，请核查后再决定是否补跑',
  'server-shutdown': '服务关闭中止了运行中的脚本',
  'invalid-output-cards': '脚本输出卡片格式不合法',
  'invalid-approval-request': '审批卡签发校验未通过',
  'output-too-large': '连接器输出超过字节上限',
  'invalid-json': '连接器输出格式无效',
  'unsupported-version': '连接器协议版本不支持',
};

export function projectRunForMobile(
  r: CockpitRunView | CockpitRunRecord,
  scrubber?: (s: string) => string,
): CockpitRunView {
  const safeError = r.errorCode && PUBLIC_ERROR_MESSAGES[r.errorCode]
    ? PUBLIC_ERROR_MESSAGES[r.errorCode]
    : r.error
      ? '执行失败，请在桌面端查看完整日志'
      : undefined;
  return {
    runId: r.runId,
    playbookId: r.playbookId,
    playbookName: scrubMobileText(r.playbookName, scrubber) ?? '',
    kind: r.kind,
    riskLevel: r.riskLevel,
    trigger: {
      source: r.trigger.source,
      ...(r.trigger.scheduleId ? { scheduleId: r.trigger.scheduleId } : {}),
      ...(r.trigger.slotKey ? { slotKey: r.trigger.slotKey } : {}),
    },
    ...(r.groupId ? { groupId: r.groupId } : {}),
    ...(r.projectId ? { projectId: r.projectId } : {}),
    status: r.status,
    ...(r.linkedTaskId ? { linkedTaskId: r.linkedTaskId } : {}),
    ...(r.linkedSessionId ? { linkedSessionId: r.linkedSessionId } : {}),
    createdAt: r.createdAt,
    ...(r.startedAt !== undefined ? { startedAt: r.startedAt } : {}),
    ...(r.finishedAt !== undefined ? { finishedAt: r.finishedAt } : {}),
    ...(r.exitCode !== undefined ? { exitCode: r.exitCode } : {}),
    ...(r.summary ? { summary: scrubMobileText(r.summary, scrubber) } : {}),
    ...(r.errorCode ? { errorCode: r.errorCode } : {}),
    ...(safeError ? { error: safeError } : {}),
    ...(r.cards ? { cards: r.cards.map(c => scrubCardForMobile(c, scrubber)) } : {}),
    ...(r.approval ? { approval: projectApprovalForMobile(r.approval, scrubber) } : {}),
    ...(r.resolution
      ? {
          resolution: {
            resolvedAt: r.resolution.resolvedAt,
            actorId: r.resolution.actorId,
            note: scrubMobileText(r.resolution.note, scrubber) ?? '',
            ...(r.resolution.releasedLock ? { releasedLock: true } : {}),
          },
        }
      : {}),
  };
}

export function projectCockpitSnapshotForMobile(
  snap: CockpitSnapshot,
  scrubber?: (s: string) => string,
): CockpitSnapshot {
  const mobilePlaybooks: CockpitPlaybookView[] = snap.playbooks
    .filter(p => p.allowMobile && !p.approvalOnly)
    .map(p => ({
      id: p.id,
      name: scrubMobileText(p.name, scrubber) ?? '',
      description: scrubMobileText(p.description, scrubber) ?? '',
      groupId: p.groupId,
      kind: p.kind,
      riskLevel: p.riskLevel,
      lockMode: p.lockMode,
      allowMobile: true,
      allowMobileApprove: p.allowMobileApprove,
      ...(p.agent ? { agent: p.agent } : {}),
      ...(p.model ? { model: p.model } : {}),
      ...(p.quotaGuard ? { quotaGuard: { ...p.quotaGuard } } : {}),
      paramsSchema: p.paramsSchema.map(s => ({ ...s })),
    }));
  const mobilePlaybookIds = new Set(mobilePlaybooks.map(p => p.id));

  const connectors: CockpitConnectorStatusView[] = snap.connectors.map(c => ({
    id: c.id,
    name: scrubMobileText(c.name, scrubber) ?? '',
    groupId: c.groupId,
    enabled: c.enabled,
    status: c.status,
    ...(c.lastSuccessAt !== undefined ? { lastSuccessAt: c.lastSuccessAt } : {}),
    ...(c.lastAttemptAt !== undefined ? { lastAttemptAt: c.lastAttemptAt } : {}),
    stale: c.stale,
    ...(c.errorCode ? { errorCode: c.errorCode } : {}),
    ...(c.errorCode && PUBLIC_ERROR_MESSAGES[c.errorCode]
      ? { errorMessage: PUBLIC_ERROR_MESSAGES[c.errorCode] }
      : c.errorMessage
        ? { errorMessage: '连接器降级，请在桌面端查看详情' }
        : {}),
    cardCount: c.cardCount,
  }));

  const cards: CockpitCardView[] = snap.cards.map(c => {
    const clean = scrubCardForMobile(c, scrubber);
    if (clean.suggestedPlaybook && !mobilePlaybookIds.has(clean.suggestedPlaybook.playbookId)) {
      delete clean.suggestedPlaybook;
    }
    return {
      ...clean,
      sourceKind: c.sourceKind,
      sourceId: c.sourceId,
      sourceName: scrubMobileText(c.sourceName, scrubber) ?? '',
      groupId: c.groupId,
      ...(c.stale ? { stale: true } : {}),
      ...(c.degraded ? { degraded: true } : {}),
    };
  });

  return {
    configured: snap.configured,
    ...(snap.configError ? { configError: '总控台配置文件异常，请在桌面端检查 cockpit.json' } : {}),
    configWarnings: [], // never leak raw config/path diagnostics to mobile
    timezone: snap.timezone,
    hasProjectGroups: snap.hasProjectGroups,
    groups: snap.groups.map(g => ({
      id: g.id,
      name: g.name,
      order: g.order,
      projectIds: [...g.projectIds],
      unregisteredProjects: g.unregisteredProjects.map(u => ({
        registryId: u.registryId,
        name: u.name,
        groupId: u.groupId,
        ...(u.stage ? { stage: u.stage } : {}),
        ...(u.domain ? { domain: u.domain } : {}),
        ...(u.types ? { types: [...u.types] } : {}),
        // path intentionally omitted on mobile
      })),
    })),
    projectLinks: { ...snap.projectLinks },
    connectors,
    cards,
    playbooks: mobilePlaybooks,
    schedules: snap.schedules.map(s => ({
      id: s.id,
      name: scrubMobileText(s.name, scrubber) ?? '',
      cron: s.cron,
      playbookId: s.playbookId,
      playbookName: scrubMobileText(s.playbookName, scrubber) ?? '',
      groupId: s.groupId,
      enabled: s.enabled,
      misfirePolicy: s.misfirePolicy,
      graceWindowSec: s.graceWindowSec,
      ...(s.lastSlotKey ? { lastSlotKey: s.lastSlotKey } : {}),
      ...(s.lastRunId ? { lastRunId: s.lastRunId } : {}),
      missed: s.missed ? { ...s.missed } : null,
    })),
    runs: snap.runs.map(r => projectRunForMobile(r, scrubber)),
    pendingApprovals: snap.pendingApprovals.map(a => projectApprovalForMobile(a, scrubber)),
    locks: [], // internal repo locks omitted on mobile
    quotaPools: snap.quotaPools,
    updatedAt: snap.updatedAt,
  };
}

// ---- Template rendering for cli_session playbooks (strictly validated params only) ----

function renderCliPromptTemplate(
  template: string,
  params: Record<string, unknown>,
  project?: Project,
): string {
  const vars: Record<string, string> = {};
  for (const [k, v] of Object.entries(params)) {
    vars[k] = String(v);
  }
  if (project) {
    vars.projectName = project.name;
    vars.projectId = project.id;
  }
  return template.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (_, key: string) =>
    Object.hasOwn(vars, key) ? vars[key] : '',
  );
}

// ---- Cockpit Controller ----

export interface CockpitControllerOptions {
  stateDir: string;
  getProjects: () => readonly Project[];
  getQuotas: () => Partial<Record<AgentKind, QuotaInfo>>;
  getActiveSessions: () => readonly ActiveSessionRef[];
  createTask: (body: Record<string, unknown>) => { task: Task; session: SessionInfo };
  broadcastCockpit: (snap: CockpitSnapshot) => void;
  onConfigChanged?: (hasCockpitConfig: boolean) => void;
  onNotify?: (event: { kind: 'cockpit_approval' | 'cockpit_brief'; title: string; summary: string; runId: string }) => void;
  now?: () => number;
  startTimers?: boolean;
}

export function createCockpitController(opts: CockpitControllerOptions) {
  const now = opts.now ?? (() => Date.now());
  let config: LoadedCockpitConfig = loadCockpitConfig(opts.stateDir);
  const runtimeWarnings: string[] = [];
  let broadcastTimer: ReturnType<typeof setTimeout> | null = null;

  const scheduleBroadcast = () => {
    if (broadcastTimer) return;
    broadcastTimer = setTimeout(() => {
      broadcastTimer = null;
      opts.broadcastCockpit(snapshot());
    }, 60);
    broadcastTimer.unref?.();
  };

  const locks = new CockpitLockManager({
    stateDir: opts.stateDir,
    initialAliases: config.aliasToPrimaryPath,
    getActiveSessions: opts.getActiveSessions,
  });

  const connectors = new CockpitConnectorManager({
    stateDir: opts.stateDir,
    configs: config.connectors,
    onChange: scheduleBroadcast,
    now,
  });

  const runs = new CockpitRunManager({
    stateDir: opts.stateDir,
    locks,
    getConfig: () => config,
    getProjects: opts.getProjects,
    now,
    onChange: scheduleBroadcast,
    onNotifyApproval: run => {
      if (run.approval) {
        opts.onNotify?.({
          kind: 'cockpit_approval',
          title: run.approval.title,
          summary: run.approval.summary,
          runId: run.runId,
        });
      }
    },
    onNotifyRunFinished: run => {
      if (run.trigger.source === 'scheduler' && run.status === 'succeeded' && run.trigger.scheduleId) {
        const sched = config.schedulesById.get(run.trigger.scheduleId);
        if (sched?.notifyOnSuccess) {
          opts.onNotify?.({
            kind: 'cockpit_brief',
            title: `${sched.name} 已就绪`,
            summary: run.summary || '今日例行扫描已完成',
            runId: run.runId,
          });
        }
      }
    },
  });

  const scheduler = new CockpitScheduler({
    stateDir: opts.stateDir,
    getConfig: () => config,
    hasValidSlotClaim: slotKey => runs.hasValidSlotClaim(slotKey),
    isGlobalSlotBusy: () => locks.isGlobalSlotBusy(),
    onTriggerSlot: (sched, slotKey, slotAt) => {
      const pb = config.playbooksById.get(sched.playbookId);
      if (!pb || pb.kind !== 'script' || pb.riskLevel !== 'read' || pb.approvalOnly) return null;
      const runId = `run_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
      if (!runs.tryClaimScheduleSlot(sched.id, slotKey, slotAt, runId)) return null;
      try {
        const run = runs.startScriptRun({
          runId,
          playbook: pb,
          params: sched.params,
          trigger: {
            source: 'scheduler',
            actorId: 'scheduler',
            scheduleId: sched.id,
            slotKey,
          },
        });
        runs.appendAudit({
          actor: 'scheduler',
          source: 'scheduler',
          action: 'schedule_triggered',
          ok: true,
          runId: run.runId,
          playbookId: pb.id,
          scheduleId: sched.id,
        });
        return { runId: run.runId };
      } catch {
        return null;
      }
    },
    now,
    onChange: scheduleBroadcast,
  });

  // Startup crash recovery (Step A/B/C)
  const recovered = runs.recoverOnStartup();
  scheduler.applyOrphanedClaims(recovered.orphanedSlots);

  if (opts.startTimers !== false && config.hasCockpitConfig) {
    scheduler.start(15_000);
    if (config.connectors.some(c => c.enabled)) {
      setTimeout(() => {
        void connectors.refreshAll({ force: false });
      }, 1500).unref?.();
    }
  }

  function snapshot(): CockpitSnapshot {
    const curNow = now();
    const grouping = buildProjectGrouping(opts.getProjects(), config);
    const runList = runs.listRuns(30);
    const runCards: CockpitCardView[] = [];
    // Include cards produced by the latest succeeded run of each playbook (so scheduled daily briefs appear on cockpit)
    const seenPlaybooks = new Set<string>();
    for (const r of runList) {
      if ((r.status === 'succeeded' || r.status === 'awaiting_approval') && r.cards?.length && !seenPlaybooks.has(r.playbookId)) {
        seenPlaybooks.add(r.playbookId);
        for (const c of r.cards) {
          runCards.push({
            ...c,
            sourceKind: 'run',
            sourceId: r.runId,
            sourceName: r.playbookName,
            groupId: c.groupId ?? r.groupId ?? 'ungrouped',
            updatedAt: c.updatedAt ?? r.finishedAt ?? r.createdAt,
          });
        }
      }
    }

    const pendingApprovals = runs.listPendingApprovals().map(toApprovalView);
    const quotaPools = buildQuotaPoolsView(opts.getQuotas(), curNow);
    const extraWarnings: string[] = [...runtimeWarnings];
    if (config.compiledMemory?.enabled) {
      const codexDev = readCodexUserDeveloperInstructions();
      if (codexDev.status === 'unparseable') {
        const w = `Codex 编译记忆注入已降级跳过（${codexDev.reason}）；Claude 与 agy 仍正常注入`;
        if (!extraWarnings.includes(w)) extraWarnings.push(w);
      }
    }

    return {
      configured: config.hasCockpitConfig,
      ...(config.configError ? { configError: config.configError } : {}),
      configWarnings: [...config.warnings, ...extraWarnings],
      timezone: config.timezone,
      hasProjectGroups: grouping.hasProjectGroups,
      groups: grouping.groups,
      projectLinks: grouping.projectLinks,
      connectors: connectors.getStatuses(),
      cards: [...runCards, ...connectors.getCards()],
      playbooks: config.playbooks.map(toPlaybookView),
      schedules: scheduler.listScheduleViews(),
      runs: runList.map(toRunView),
      pendingApprovals,
      locks: locks.listLockViews(),
      quotaPools,
      updatedAt: curNow,
    };
  }

  function checkQuotaGuardForPlaybook(pb: CockpitPlaybookConfig, forceOnLowQuota: boolean): void {
    if (!pb.quotaGuard || forceOnLowQuota) return;
    const pools = buildQuotaPoolsView(opts.getQuotas(), now());
    const match = pools.find(
      p => p.agent === pb.quotaGuard!.agent && (!pb.quotaGuard!.pool || p.pool === pb.quotaGuard!.pool),
    );
    if (!match || match.expired) return;
    if (match.usedPercent >= pb.quotaGuard.maxUsedPercent) {
      throw new CockpitRunError(
        409,
        `${match.poolLabel} 额度已用 ${Math.round(match.usedPercent)}%（阈值 ${pb.quotaGuard.maxUsedPercent}%），建议延后或人工换用其他 CLI；如仍需启动请二次确认`,
        'quota-low',
        {
          agent: match.agent,
          pool: match.pool,
          poolLabel: match.poolLabel,
          usedPercent: match.usedPercent,
          resetsAt: match.resetsAt,
          sampledAt: match.sampledAt,
        },
      );
    }
  }

  function runWithIdempotency<T>(optsIdem: {
    method: string;
    pathname: string;
    idempotencyKeyHeader: unknown;
    normalizedBody: unknown;
    execute: () => { statusCode: number; body: T; runId?: string };
  }): { statusCode: number; body: T; replayed: boolean } {
    const key = runs.validateIdempotencyKeyHeader(optsIdem.idempotencyKeyHeader);
    const gate = runs.beginIdempotency({
      method: optsIdem.method,
      pathname: optsIdem.pathname,
      idempotencyKey: key,
      normalizedBody: optsIdem.normalizedBody,
    });
    if (gate.kind === 'replay') {
      return { statusCode: gate.statusCode, body: gate.responseBody as T, replayed: true };
    }
    try {
      const res = optsIdem.execute();
      runs.completeIdempotency(gate.scopeKey, gate.requestHash, res.statusCode, res.body, res.runId);
      return { statusCode: res.statusCode, body: res.body, replayed: false };
    } catch (e) {
      const code = (e as { code?: string }).code;
      // Transient / pre-side-effect conflicts release the in_progress placeholder so the caller can retry cleanly
      const transient =
        code === 'runner-busy' ||
        code === 'repo-locked-by-run' ||
        code === 'repo-locked-by-session' ||
        code === 'quota-low' ||
        code === 'confirmation-required' ||
        code === 'snapshot-write-failed' ||
        code === 'approval-desktop-only' ||
        code === 'invalid-params' ||
        code === 'unknown-param' ||
        code === 'missing-param' ||
        code === 'invalid-param' ||
        code === 'invalid-project' ||
        code === 'playbook-not-found' ||
        code === 'playbook-forbidden' ||
        code === 'schedule-not-found' ||
        code === 'no-missed-slot';
      if (transient) {
        runs.abortIdempotency(gate.scopeKey);
      } else {
        const status = typeof (e as { status?: number }).status === 'number' ? (e as { status: number }).status : 500;
        const message = (e as Error).message || '请求失败';
        runs.completeIdempotency(gate.scopeKey, gate.requestHash, status, { error: message, ...(code ? { code } : {}) });
      }
      throw e;
    }
  }

  function triggerPlaybook(input: {
    playbookId: string;
    body: Record<string, unknown>;
    idempotencyKeyHeader: unknown;
    source: 'desktop' | 'mobile';
    actorId: string;
  }): { statusCode: number; body: { run: CockpitRunView }; replayed: boolean } {
    const pb = config.playbooksById.get(input.playbookId);
    if (!pb) throw new CockpitRunError(404, `剧本不存在：${input.playbookId}`, 'playbook-not-found');
    if (pb.approvalOnly || pb.riskLevel === 'external') {
      throw new CockpitRunError(403, '该剧本仅允许经审批卡校验通过后触发，禁止直接调用', 'playbook-forbidden');
    }
    if (input.source === 'mobile' && !pb.allowMobile) {
      throw new CockpitRunError(403, '该剧本未对手机端开放', 'playbook-forbidden');
    }

    const rawParams = input.body.params ?? {};
    const confirmed = input.body.confirmed === true;
    const forceOnLowQuota = input.body.forceOnLowQuota === true;
    const validProjectIds = new Set(opts.getProjects().map(p => p.id));
    const validatedParams = validatePlaybookParams(pb, rawParams, validProjectIds);

    return runWithIdempotency({
      method: 'POST',
      pathname: `/api/cockpit/playbooks/${pb.id}/trigger`,
      idempotencyKeyHeader: input.idempotencyKeyHeader,
      normalizedBody: { playbookId: pb.id, params: validatedParams, confirmed, forceOnLowQuota },
      execute: () => {
        if (pb.riskLevel === 'write-local' && !confirmed) {
          throw new CockpitRunError(409, '该剧本会改动本地工作区，请先二次确认（confirmed: true）', 'confirmation-required');
        }
        if (pb.kind === 'cli_session') {
          checkQuotaGuardForPlaybook(pb, forceOnLowQuota);
          const pid = typeof validatedParams.projectId === 'string' ? validatedParams.projectId : opts.getProjects()[0]?.id ?? '';
          const project = opts.getProjects().find(p => p.id === pid);
          if (!project) throw new CockpitRunError(400, 'cli_session 剧本需要有效的目标项目', 'invalid-project');
          const prompt = renderCliPromptTemplate(pb.promptTemplate || '', validatedParams, project);
          // Goes through createTask -> SessionManager.spawn (enforces bidirectional repo lock guard!)
          const created = opts.createTask({
            projectId: project.id,
            agent: pb.agent,
            ...(pb.model ? { model: pb.model } : {}),
            title: `${pb.name} · ${project.name}`.slice(0, 80),
            prompt,
          });
          const runId = `run_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
          const run: CockpitRunRecord = {
            version: 1,
            runId,
            playbookId: pb.id,
            playbookName: pb.name,
            kind: 'cli_session',
            riskLevel: pb.riskLevel,
            lockMode: 'none',
            trigger: {
              source: input.source,
              actorId: input.actorId,
              idempotencyKey: String(input.idempotencyKeyHeader),
            },
            params: validatedParams,
            groupId: pb.groupId,
            projectId: project.id,
            status: 'running',
            linkedTaskId: created.task.id,
            linkedSessionId: created.session.id,
            createdAt: now(),
            startedAt: now(),
            summary: `已启动 ${pb.agent} 交互会话（${project.name}）`,
          };
          runs.saveRun(run);
          runs.appendAudit({
            actor: input.actorId,
            source: input.source,
            action: 'playbook_cli_triggered',
            ok: true,
            runId: run.runId,
            playbookId: pb.id,
          });
          return { statusCode: 202, body: { run: toRunView(run) }, runId: run.runId };
        }

        const run = runs.startScriptRun({
          playbook: pb,
          params: validatedParams,
          trigger: {
            source: input.source,
            actorId: input.actorId,
            idempotencyKey: String(input.idempotencyKeyHeader),
          },
        });
        runs.appendAudit({
          actor: input.actorId,
          source: input.source,
          action: 'playbook_script_triggered',
          ok: true,
          runId: run.runId,
          playbookId: pb.id,
        });
        return { statusCode: 202, body: { run: toRunView(run) }, runId: run.runId };
      },
    });
  }

  function catchupSchedule(input: {
    scheduleId: string;
    body: Record<string, unknown>;
    idempotencyKeyHeader: unknown;
    source: 'desktop' | 'mobile';
    actorId: string;
  }): { statusCode: number; body: { run: CockpitRunView }; replayed: boolean } {
    const sched = config.schedulesById.get(input.scheduleId);
    if (!sched) throw new CockpitRunError(404, `定时任务不存在：${input.scheduleId}`, 'schedule-not-found');
    const pb = config.playbooksById.get(sched.playbookId);
    if (!pb || pb.kind !== 'script' || pb.riskLevel !== 'read' || pb.approvalOnly) {
      throw new CockpitRunError(400, '该定时任务绑定的剧本不可补跑', 'playbook-forbidden');
    }
    const missed = scheduler.getMissed(sched.id);
    const targetSlotKey =
      typeof input.body.missedSlotKey === 'string' && input.body.missedSlotKey.trim()
        ? input.body.missedSlotKey.trim()
        : missed?.latestSlotKey ?? '';

    return runWithIdempotency({
      method: 'POST',
      pathname: `/api/cockpit/schedules/${sched.id}/catchup`,
      idempotencyKeyHeader: input.idempotencyKeyHeader,
      normalizedBody: { scheduleId: sched.id, missedSlotKey: targetSlotKey },
      execute: () => {
        if (!missed || !targetSlotKey) {
          throw new CockpitRunError(409, '当前没有待补跑的已错过调度项', 'no-missed-slot');
        }
        const runId = `run_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
        const claimed = runs.tryClaimCatchup(sched.id, targetSlotKey, missed.latestSlotAt, runId);
        if (!claimed.ok) {
          throw new CockpitRunError(
            409,
            '该错过窗口已被其他设备抢占补跑',
            'catchup-already-claimed',
            claimed.existingRunId ? { runId: claimed.existingRunId } : undefined,
          );
        }
        const run = runs.startScriptRun({
          runId,
          playbook: pb,
          params: sched.params,
          trigger: {
            source: 'catchup',
            actorId: input.actorId,
            scheduleId: sched.id,
            slotKey: targetSlotKey,
            idempotencyKey: String(input.idempotencyKeyHeader),
          },
        });
        scheduler.clearMissed(sched.id, run.runId);
        runs.appendAudit({
          actor: input.actorId,
          source: input.source,
          action: 'schedule_catchup',
          ok: true,
          runId: run.runId,
          scheduleId: sched.id,
          playbookId: pb.id,
        });
        return { statusCode: 202, body: { run: toRunView(run) }, runId: run.runId };
      },
    });
  }

  function dismissSchedule(input: {
    scheduleId: string;
    idempotencyKeyHeader: unknown;
    source: 'desktop' | 'mobile';
    actorId: string;
  }): { statusCode: number; body: { ok: true }; replayed: boolean } {
    if (!config.schedulesById.has(input.scheduleId)) {
      throw new CockpitRunError(404, `定时任务不存在：${input.scheduleId}`, 'schedule-not-found');
    }
    return runWithIdempotency({
      method: 'POST',
      pathname: `/api/cockpit/schedules/${input.scheduleId}/dismiss`,
      idempotencyKeyHeader: input.idempotencyKeyHeader,
      normalizedBody: { scheduleId: input.scheduleId },
      execute: () => {
        scheduler.dismissMissed(input.scheduleId);
        runs.appendAudit({
          actor: input.actorId,
          source: input.source,
          action: 'schedule_missed_dismissed',
          ok: true,
          scheduleId: input.scheduleId,
        });
        return { statusCode: 200, body: { ok: true as const } };
      },
    });
  }

  function decideApproval(input: {
    approvalId: string;
    body: Record<string, unknown>;
    idempotencyKeyHeader: unknown;
    source: 'desktop' | 'mobile';
    actorId: string;
  }): { statusCode: number; body: { run: CockpitRunView }; replayed: boolean } {
    const decision = input.body.decision;
    if (decision !== 'approve' && decision !== 'reject') {
      throw new CockpitRunError(400, 'decision 必须为 approve 或 reject', 'invalid-decision');
    }
    const runId = typeof input.body.runId === 'string' ? input.body.runId.trim() : '';
    const version = typeof input.body.version === 'number' ? input.body.version : -1;
    const contentSha256 = typeof input.body.contentSha256 === 'string' ? input.body.contentSha256.trim() : '';
    const nonce = typeof input.body.nonce === 'string' ? input.body.nonce.trim() : '';
    const note = typeof input.body.note === 'string' ? input.body.note.trim() : undefined;
    if (!runId || !Number.isInteger(version) || version < 1 || !contentSha256 || !nonce) {
      throw new CockpitRunError(400, '缺少审批必需字段（runId/version/contentSha256/nonce）', 'invalid-params');
    }

    // Live check BEFORE idempotency replay: if action playbook was downgraded to desktop-only, mobile MUST NOT replay or approve!
    if (input.source === 'mobile') {
      const found = runs.findApproval(input.approvalId);
      if (found) {
        const livePb = config.playbooksById.get(found.approval.actionPlaybookId);
        const liveAllow = livePb ? livePb.allowMobileApprove : found.approval.allowMobileApprove;
        if (!liveAllow) {
          throw new CockpitRunError(403, '该审批动作仅允许在桌面端批准', 'approval-desktop-only');
        }
      }
    }

    return runWithIdempotency({
      method: 'POST',
      pathname: `/api/cockpit/approvals/${input.approvalId}/decision`,
      idempotencyKeyHeader: input.idempotencyKeyHeader,
      normalizedBody: { approvalId: input.approvalId, decision, runId, version, contentSha256, nonce },
      execute: () => {
        const res = runs.decideApproval({
          approvalId: input.approvalId,
          decision,
          runId,
          version,
          contentSha256,
          nonce,
          note,
          actorId: input.actorId,
          source: input.source,
        });
        return { statusCode: res.statusCode, body: { run: toRunView(res.run) }, runId: res.run.runId };
      },
    });
  }

  function resolveRun(input: {
    runId: string;
    body: Record<string, unknown>;
    idempotencyKeyHeader: unknown;
    actorId: string;
  }): { statusCode: number; body: { run: CockpitRunView }; replayed: boolean } {
    const note = typeof input.body.note === 'string' ? input.body.note.trim() : '';
    const releaseTaintedLock = input.body.releaseTaintedLock === true;
    return runWithIdempotency({
      method: 'POST',
      pathname: `/api/cockpit/runs/${input.runId}/resolve`,
      idempotencyKeyHeader: input.idempotencyKeyHeader,
      normalizedBody: { runId: input.runId, note, releaseTaintedLock },
      execute: () => {
        const updated = runs.resolveRun({
          runId: input.runId,
          actorId: input.actorId,
          note,
          releaseTaintedLock,
        });
        return { statusCode: 200, body: { run: toRunView(updated) }, runId: updated.runId };
      },
    });
  }

  function releaseLockByHash(input: {
    lockKeyHash: string;
    idempotencyKeyHeader: unknown;
    actorId: string;
  }): { statusCode: number; body: { ok: true; releasedLockKeyHash: string }; replayed: boolean } {
    return runWithIdempotency({
      method: 'POST',
      pathname: `/api/cockpit/locks/${input.lockKeyHash}/release`,
      idempotencyKeyHeader: input.idempotencyKeyHeader,
      normalizedBody: { lockKeyHash: input.lockKeyHash },
      execute: () => {
        const released = locks.forceReleaseLockByHash(input.lockKeyHash, id => runs.isManagedRunActive(id));
        runs.appendAudit({
          actor: input.actorId,
          source: 'desktop',
          action: 'lock_force_released',
          ok: true,
          runId: released.runId,
          detail: released.lockKeyHash,
        });
        scheduleBroadcast();
        return { statusCode: 200, body: { ok: true as const, releasedLockKeyHash: released.lockKeyHash } };
      },
    });
  }

  function reloadConfig(): CockpitSnapshot {
    config = loadCockpitConfig(opts.stateDir);
    runtimeWarnings.length = 0;
    locks.updateAliases(config.aliasToPrimaryPath);
    connectors.setConfigs(config.connectors);
    if (opts.startTimers !== false) {
      if (config.hasCockpitConfig) scheduler.start(15_000);
      else scheduler.stop();
    }
    opts.onConfigChanged?.(config.hasCockpitConfig);
    runs.appendAudit({
      actor: 'desktop',
      source: 'desktop',
      action: 'config_reloaded',
      ok: !config.configError,
      ...(config.configError ? { code: 'config-error', detail: config.configError } : {}),
    });
    const next = snapshot();
    opts.broadcastCockpit(next);
    return next;
  }

  async function refreshConnector(id: string): Promise<CockpitSnapshot> {
    if (id === 'all') {
      await connectors.refreshAll({ force: true });
    } else {
      const found = await connectors.refreshOne(id, { force: true });
      if (!found) throw new CockpitRunError(404, `连接器不存在或未启用：${id}`, 'connector-not-found');
    }
    return snapshot();
  }

  function getRunView(runId: string): CockpitRunView {
    const r = runs.getRun(runId);
    if (!r) throw new CockpitRunError(404, 'Run 不存在', 'run-not-found');
    return toRunView(r);
  }

  function getRegistryExtraDirs(): string[] {
    const dirs: string[] = [];
    if (config.projectsRegistry?.path) dirs.push(config.projectsRegistry.path);
    for (const p of config.registryProjects) {
      dirs.push(p.path, ...p.extraPaths);
    }
    for (const c of config.connectors) {
      if (c.cwd) dirs.push(c.cwd);
    }
    for (const pb of config.playbooks) {
      if (pb.cwd) dirs.push(pb.cwd);
    }
    return dirs;
  }

  function getCompiledMemoryForPath(cwd: string): LoadedCompiledMemory | null {
    const res = loadCompiledMemoryForProject(cwd, config);
    if (res?.warnings?.length) {
      let added = false;
      for (const w of res.warnings) {
        if (!runtimeWarnings.includes(w)) {
          runtimeWarnings.push(w);
          if (runtimeWarnings.length > 20) runtimeWarnings.shift();
          added = true;
        }
      }
      if (added) scheduleBroadcast();
    }
    return res;
  }

  function forwardCockpitError(err: unknown): { status: number; message: string; code?: string; extra?: Record<string, unknown> } | null {
    if (err instanceof CockpitConfigError) return { status: err.status, message: err.message, code: err.code };
    if (err instanceof CockpitRunError) return { status: err.status, message: err.message, code: err.code, extra: err.extra };
    if (err instanceof CockpitLockError) {
      return { status: err.status, message: err.message, code: err.code, ...(err.lock ? { extra: { lock: err.lock } } : {}) };
    }
    return null;
  }

  return {
    hasCockpitConfig: () => config.hasCockpitConfig,
    getConfig: () => config,
    locks,
    runs,
    scheduler,
    connectors,
    snapshot,
    getRunView,
    reloadConfig,
    refreshConnector,
    triggerPlaybook,
    catchupSchedule,
    dismissSchedule,
    decideApproval,
    resolveRun,
    releaseLockByHash,
    getAudit: (limit?: number): CockpitAuditEntry[] => runs.readAudit(limit),
    appendAudit: (entry: Omit<CockpitAuditEntry, 'ts'> & { ts?: number }) => runs.appendAudit(entry),
    getRegistryExtraDirs,
    getCompiledMemoryForPath,
    forwardCockpitError,
    async shutdown() {
      if (broadcastTimer) {
        clearTimeout(broadcastTimer);
        broadcastTimer = null;
      }
      scheduler.stop();
      await runs.shutdown();
    },
  };
}

export type CockpitController = ReturnType<typeof createCockpitController>;
