import crypto from 'node:crypto';
import type {
  AgentKind,
  ButlerActionView,
  ButlerBriefing,
  ButlerLaneView,
  ButlerLiveState,
  ButlerProjectSignal,
  ButlerSuggestion,
  ButlerTodoItem,
  ButlerTodoPriority,
  ButlerTodoStatus,
  Card,
  CockpitApprovalView,
  CockpitAuditEntry,
  CockpitBatchTriggerItemResult,
  CockpitBatchTriggerResponse,
  CockpitCardInput,
  CockpitCardView,
  CockpitConnectorStatusView,
  CockpitPlaybookView,
  CockpitPluginView,
  CockpitQuotaPoolView,
  CockpitRunOrigin,
  CockpitRunView,
  CockpitScheduleView,
  CockpitSnapshot,
  GitInfo,
  JarvisSiteLaunchResponse,
  JarvisSiteLaunchResultItem,
  Project,
  QuotaInfo,
  QuotaWindow,
  SessionActivity,
  SessionInfo,
  Task,
} from '../shared/protocol.ts';
import { isActionableReview } from '../shared/protocol.ts';
import { readCodexUserDeveloperInstructions } from './agents.ts';
import { CockpitServiceManager } from './cockpitServices.ts';
import {
  JarvisSiteProbeManager,
  JarvisSnoozeStore,
  buildJarvisSnapshot,
  projectJarvisForMobile,
} from './cockpitJarvis.ts';
import {
  ButlerBriefingManager,
  ButlerSignalCollector,
  ButlerTodoStore,
  captureButlerIdea,
  formatDatePartsInTz,
  type BriefingContext,
} from './cockpitButler.ts';
import {
  CockpitConfigError,
  CockpitGroupOverrideStore,
  buildProjectGrouping,
  canonicalPath,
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
import { scrubAroundWebUrls } from './webUrls.ts';

const QUOTA_STALE_MS = 30 * 60_000;
const QUOTA_WARN_PCT = 80;
const STALE_REVIEW_MS = 48 * 3600_000; // older deliveries are backlog, not today's to-do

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

function scrubMobileText(text: unknown, scrubber?: (s: string) => string): string | undefined {
  if (typeof text !== 'string' || !text) return undefined;
  const first = scrubber ? scrubber(text) : text;
  return scrubAroundWebUrls(first, part => part.replace(GENERIC_ABS_PATH_RE, '[path]'));
}

function scrubCardForMobile(
  c: CockpitCardInput,
  scrubber?: (s: string) => string,
  mobilePlaybookIds?: ReadonlySet<string>,
): CockpitCardInput {
  const sp = c.suggestedPlaybook;
  const allowSuggested = sp && (!mobilePlaybookIds || mobilePlaybookIds.has(sp.playbookId));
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
            ...(it.projectId ? { projectId: it.projectId } : {}),
            ...(it.liveStatus ? { liveStatus: it.liveStatus } : {}),
            // projectPath & desktop sessionId intentionally omitted on mobile
          })),
        }
      : {}),
    ...(allowSuggested
      ? {
          suggestedPlaybook: {
            playbookId: sp.playbookId,
            label: scrubMobileText(sp.label, scrubber) ?? '',
            // raw params intentionally omitted on mobile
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
  mobilePlaybookIds?: ReadonlySet<string>,
): CockpitRunView {
  const safeError = r.errorCode && PUBLIC_ERROR_MESSAGES[r.errorCode]
    ? PUBLIC_ERROR_MESSAGES[r.errorCode]
    : r.error
      ? '执行失败，请在桌面端查看完整日志'
      : undefined;
  const safePlaybookId = !mobilePlaybookIds || mobilePlaybookIds.has(r.playbookId) ? r.playbookId : '';
  return {
    runId: r.runId,
    playbookId: safePlaybookId,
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
    // linkedSessionId intentionally omitted on mobile
    createdAt: r.createdAt,
    ...(r.startedAt !== undefined ? { startedAt: r.startedAt } : {}),
    ...(r.finishedAt !== undefined ? { finishedAt: r.finishedAt } : {}),
    ...(r.exitCode !== undefined ? { exitCode: r.exitCode } : {}),
    ...(r.summary ? { summary: scrubMobileText(r.summary, scrubber) } : {}),
    ...(r.errorCode ? { errorCode: r.errorCode } : {}),
    ...(safeError ? { error: safeError } : {}),
    ...(r.cards ? { cards: r.cards.map(c => scrubCardForMobile(c, scrubber, mobilePlaybookIds)) } : {}),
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

export function projectBatchTriggerResponseForMobile(
  res: CockpitBatchTriggerResponse,
  scrubber?: (s: string) => string,
  mobilePlaybookIds?: ReadonlySet<string>,
): CockpitBatchTriggerResponse {
  const safePlaybookId = !mobilePlaybookIds || mobilePlaybookIds.has(res.playbookId) ? res.playbookId : '';
  return {
    playbookId: safePlaybookId,
    startedCount: res.startedCount,
    skippedCount: res.skippedCount,
    failedCount: res.failedCount,
    results: res.results.map((item) => {
      const safeMsg =
        item.code && PUBLIC_ERROR_MESSAGES[item.code]
          ? PUBLIC_ERROR_MESSAGES[item.code]
          : item.status === 'failed'
            ? '发车失败，请在桌面端查看详情'
            : scrubMobileText(item.message, scrubber);
      return {
        projectId: item.projectId,
        projectName: scrubMobileText(item.projectName, scrubber) ?? '',
        agent: item.agent,
        status: item.status,
        ...(item.run ? { run: projectRunForMobile(item.run, scrubber, mobilePlaybookIds) } : {}),
        ...(item.code ? { code: item.code } : {}),
        ...(safeMsg ? { message: safeMsg } : {}),
        // sessionId intentionally omitted on mobile
      };
    }),
  };
}

export function projectJarvisSiteLaunchForMobile(
  res: JarvisSiteLaunchResponse,
  scrubber?: (s: string) => string,
): JarvisSiteLaunchResponse {
  return {
    startedCount: res.startedCount,
    alreadyRunningCount: res.alreadyRunningCount,
    failedCount: res.failedCount,
    results: res.results.map(item => {
      const safeMsg =
        item.code && PUBLIC_ERROR_MESSAGES[item.code]
          ? PUBLIC_ERROR_MESSAGES[item.code]
          : item.status === 'failed'
            ? '发车失败，请在桌面端查看详情'
            : scrubMobileText(item.message, scrubber);
      return {
        projectId: item.projectId,
        projectName: scrubMobileText(item.projectName, scrubber) ?? '',
        agent: item.agent,
        status: item.status,
        ...(item.taskId ? { taskId: item.taskId } : {}),
        ...(item.runId ? { runId: item.runId } : {}),
        ...(item.code ? { code: item.code } : {}),
        ...(safeMsg ? { message: safeMsg } : {}),
        // sessionId intentionally omitted on mobile
      };
    }),
  };
}

export function stripTrailingIsoDate(id: string): string {
  return id.replace(/[-_.]20\d{2}-\d{2}-\d{2}$/, '');
}

export function dedupeCockpitCards(cards: readonly CockpitCardView[]): CockpitCardView[] {
  const best = new Map<string, CockpitCardView>();
  const order: string[] = [];
  for (const c of cards) {
    const semKey = (c.dedupeKey && c.dedupeKey.trim()) || stripTrailingIsoDate(c.id);
    const key = `${c.groupId || 'ungrouped'}:${semKey}`;
    const prev = best.get(key);
    if (!prev) {
      best.set(key, c);
      order.push(key);
      continue;
    }
    const prevDegraded = Boolean(prev.degraded);
    const curDegraded = Boolean(c.degraded);
    let pickCur = false;
    if (prevDegraded !== curDegraded) {
      pickCur = !curDegraded;
    } else if ((c.updatedAt ?? 0) !== (prev.updatedAt ?? 0)) {
      pickCur = (c.updatedAt ?? 0) > (prev.updatedAt ?? 0);
    } else if (c.sourceKind === 'connector' && prev.sourceKind !== 'connector') {
      pickCur = true;
    }
    if (pickCur) best.set(key, c);
  }
  return order.map(k => best.get(k)!);
}

function hashItemKey(itemKey: string): string {
  return crypto.createHash('sha256').update(itemKey).digest('hex').slice(0, 12);
}

export function computeActionKey(playbookId: string, projectId?: string, itemKey?: string): string {
  const pb = playbookId.trim();
  const pid = projectId?.trim() || '';
  const item = itemKey?.trim() || '';
  const itemToken = item ? (item.startsWith('h_') && item.length === 14 ? item : `h_${hashItemKey(item)}`) : '';
  if (pid && itemToken) return `${pb}::${pid}::${itemToken}`;
  if (pid) return `${pb}::${pid}`;
  if (itemToken) return `${pb}::${itemToken}`;
  return pb;
}

function parseRunOrigin(raw: unknown): CockpitRunOrigin | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const kind = o.kind;
  if (kind !== 'todo' && kind !== 'routine' && kind !== 'card' && kind !== 'suggestion' && kind !== 'launcher') {
    return undefined;
  }
  const str = (v: unknown, max = 120): string | undefined =>
    typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined;
  const todoId = str(o.todoId, 64);
  const cardId = str(o.cardId, 80);
  const cardItemKey = str(o.cardItemKey, 80);
  const suggestionId = str(o.suggestionId, 80);
  const actionKey = str(o.actionKey, 160);
  return {
    kind,
    ...(todoId ? { todoId } : {}),
    ...(cardId ? { cardId } : {}),
    ...(cardItemKey ? { cardItemKey } : {}),
    ...(suggestionId ? { suggestionId } : {}),
    ...(actionKey ? { actionKey } : {}),
  };
}

const SAFE_AK_SEG_RE = /^[A-Za-z0-9._-]+$/;
const HASHED_ITEM_SEG_RE = /^h_[0-9a-f]{12}$/;

function sanitizeMobileActionKey(ak: string | undefined, allowedPlaybookId?: string): string | undefined {
  if (!ak) return undefined;
  const parts = ak.split('::');
  if (parts.length === 0 || parts.length > 3) return undefined;
  const pb = parts[0];
  if (!pb || !SAFE_AK_SEG_RE.test(pb)) return undefined;
  if (allowedPlaybookId && pb !== allowedPlaybookId) return undefined;
  if (parts.length === 1) return pb;
  const seg1 = parts[1];
  if (parts.length === 2) {
    if (HASHED_ITEM_SEG_RE.test(seg1) || SAFE_AK_SEG_RE.test(seg1)) return `${pb}::${seg1}`;
    // Legacy persisted unhashed item token -> re-hash so raw titles/paths never reach mobile
    return `${pb}::h_${hashItemKey(seg1)}`;
  }
  const seg2 = parts[2];
  if (!SAFE_AK_SEG_RE.test(seg1)) return undefined;
  const safeItem = HASHED_ITEM_SEG_RE.test(seg2) ? seg2 : `h_${hashItemKey(seg2)}`;
  return `${pb}::${seg1}::${safeItem}`;
}

export function projectTodoForMobile(
  t: ButlerTodoItem,
  mobilePlaybookIds: ReadonlySet<string>,
  scrubber?: (s: string) => string,
): ButlerTodoItem {
  const allowPb = Boolean(t.playbookId && mobilePlaybookIds.has(t.playbookId));
  const safeAk = allowPb ? sanitizeMobileActionKey(t.links?.actionKey, t.playbookId) : undefined;
  const safeLinks = t.links
    ? {
        ...(t.links.taskId ? { taskId: t.links.taskId } : {}),
        ...(t.links.runId ? { runId: t.links.runId } : {}),
        ...(safeAk ? { actionKey: safeAk } : {}),
        // sessionId omitted on mobile cockpit; actionKey strictly validated/hashed to prevent legacy path leaks
      }
    : undefined;
  return {
    id: t.id,
    title: scrubMobileText(t.title, scrubber) ?? '',
    ...(t.note ? { note: scrubMobileText(t.note, scrubber) } : {}),
    priority: t.priority,
    status: t.status,
    source: t.source,
    ...(t.groupId ? { groupId: t.groupId } : {}),
    ...(t.projectId ? { projectId: t.projectId } : {}),
    ...(allowPb && t.playbookId ? { playbookId: t.playbookId } : {}),
    ...(t.snoozeUntilDate ? { snoozeUntilDate: t.snoozeUntilDate } : {}),
    ...(safeLinks && Object.keys(safeLinks).length > 0 ? { links: safeLinks } : {}),
    ...(t.closedBy ? { closedBy: t.closedBy } : {}),
    ...(t.manualOverrideAt ? { manualOverrideAt: t.manualOverrideAt } : {}),
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
  };
}

export function projectActionForMobile(
  a: ButlerActionView,
  mobilePlaybookIds: ReadonlySet<string>,
  scrubber?: (s: string) => string,
): ButlerActionView {
  const allowPb = Boolean(a.playbookId && mobilePlaybookIds.has(a.playbookId));
  // Never leak desktop-only playbookId inside synthetic id or actionKey on mobile
  const safeId =
    a.playbookId && !allowPb && a.id.includes(a.playbookId)
      ? a.id.replaceAll(a.playbookId, 'redacted')
      : a.id;
  const safeAk = allowPb ? sanitizeMobileActionKey(a.actionKey, a.playbookId) : undefined;
  return {
    id: safeId,
    kind: a.kind,
    groupId: a.groupId,
    title: scrubMobileText(a.title, scrubber) ?? '',
    ...(a.subtitle ? { subtitle: scrubMobileText(a.subtitle, scrubber) } : {}),
    ...(a.note ? { note: scrubMobileText(a.note, scrubber) } : {}),
    priority: a.priority,
    liveState: a.liveState,
    ...(a.liveBadge ? { liveBadge: scrubMobileText(a.liveBadge, scrubber) } : {}),
    ...(a.projectId ? { projectId: a.projectId } : {}),
    ...(a.projectName ? { projectName: scrubMobileText(a.projectName, scrubber) } : {}),
    ...(allowPb && a.playbookId ? { playbookId: a.playbookId } : {}),
    ...(allowPb && a.playbookLabel ? { playbookLabel: scrubMobileText(a.playbookLabel, scrubber) } : {}),
    // playbookParams intentionally stripped on mobile (server-only / typed prompt)
    ...(a.todoId ? { todoId: a.todoId } : {}),
    ...(a.suggestionId ? { suggestionId: a.suggestionId } : {}),
    ...(a.cardId ? { cardId: a.cardId } : {}),
    ...(a.cardItemKey ? { cardItemKey: scrubMobileText(a.cardItemKey, scrubber) } : {}),
    ...(safeAk ? { actionKey: safeAk } : {}),
    ...(a.linkedTaskId ? { linkedTaskId: a.linkedTaskId } : {}),
    // linkedSessionId intentionally omitted on mobile
    ...(a.linkedRunId ? { linkedRunId: a.linkedRunId } : {}),
    ...(a.closedBy ? { closedBy: a.closedBy } : {}),
    ...(a.updatedAt ? { updatedAt: a.updatedAt } : {}),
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
      paramsSchema: p.paramsSchema.map(s => ({
        ...s,
        label: scrubMobileText(s.label, scrubber) ?? s.name,
        ...(typeof s.defaultValue === 'string' ? { defaultValue: scrubMobileText(s.defaultValue, scrubber) ?? '' } : {}),
      })),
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
    if (clean.suggestedPlaybook) {
      if (!mobilePlaybookIds.has(clean.suggestedPlaybook.playbookId)) {
        delete clean.suggestedPlaybook;
      } else {
        clean.suggestedPlaybook = {
          playbookId: clean.suggestedPlaybook.playbookId,
          label: clean.suggestedPlaybook.label,
        };
      }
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

  const projectSignals: Record<string, ButlerProjectSignal> = {};
  for (const [pid, sig] of Object.entries(snap.projectSignals ?? {})) {
    projectSignals[pid] = {
      projectId: sig.projectId,
      source: sig.source,
      ...(sig.stage ? { stage: scrubMobileText(sig.stage, scrubber) } : {}),
      ...(sig.summary ? { summary: scrubMobileText(sig.summary, scrubber) } : {}),
      ...(sig.nextStep ? { nextStep: scrubMobileText(sig.nextStep, scrubber) } : {}),
      ...(sig.blocker ? { blocker: scrubMobileText(sig.blocker, scrubber) } : {}),
      ...(sig.branch ? { branch: sig.branch } : {}),
      ...(sig.dirtyCount !== undefined ? { dirtyCount: sig.dirtyCount } : {}),
      ...(sig.lastCommitAt !== undefined ? { lastCommitAt: sig.lastCommitAt } : {}),
      ...(sig.lastCommitSubject ? { lastCommitSubject: scrubMobileText(sig.lastCommitSubject, scrubber) } : {}),
      activeTaskCount: sig.activeTaskCount,
      needsAttentionCount: sig.needsAttentionCount,
      updatedAt: sig.updatedAt,
      activeScore: sig.activeScore,
    };
  }

  const briefing: ButlerBriefing = {
    date: snap.briefing.date,
    mode: snap.briefing.mode,
    ...(snap.briefing.provider ? { provider: snap.briefing.provider } : {}),
    generatedAt: snap.briefing.generatedAt,
    greeting: scrubMobileText(snap.briefing.greeting, scrubber) ?? '',
    headline: scrubMobileText(snap.briefing.headline, scrubber) ?? '',
    paragraphs: snap.briefing.paragraphs.map(p => scrubMobileText(p, scrubber) ?? ''),
    priorities: snap.briefing.priorities.map(pr => ({
      id: pr.id,
      title: scrubMobileText(pr.title, scrubber) ?? '',
      reason: scrubMobileText(pr.reason, scrubber) ?? '',
      urgency: pr.urgency,
      ...(pr.projectId ? { projectId: pr.projectId } : {}),
      ...(pr.playbookId && mobilePlaybookIds.has(pr.playbookId)
        ? { playbookId: pr.playbookId }
        : {}),
    })),
    suggestions: snap.briefing.suggestions.map(s => ({
      id: s.id,
      title: scrubMobileText(s.title, scrubber) ?? '',
      rationale: scrubMobileText(s.rationale, scrubber) ?? '',
      category: s.category,
      ...(s.projectId ? { projectId: s.projectId } : {}),
      ...(s.suggestedPlaybook && mobilePlaybookIds.has(s.suggestedPlaybook.playbookId)
        ? {
            suggestedPlaybook: {
              playbookId: s.suggestedPlaybook.playbookId,
              label: scrubMobileText(s.suggestedPlaybook.label, scrubber) ?? '',
            },
          }
        : {}),
      status: s.status,
    })),
    factPackBytes: snap.briefing.factPackBytes,
    ...(snap.briefing.error ? { error: 'AI 简报暂不可用，已使用确定性汇总' } : {}),
  };

  const todos: ButlerTodoItem[] = (snap.todos ?? []).map(t => projectTodoForMobile(t, mobilePlaybookIds, scrubber));
  const lanes: ButlerLaneView[] = (snap.lanes ?? []).map(l => ({
    groupId: l.groupId,
    name: scrubMobileText(l.name, scrubber) ?? '',
    order: l.order,
    summary: scrubMobileText(l.summary, scrubber) ?? '',
    collapsedByDefault: l.collapsedByDefault,
    counts: { ...l.counts },
    actions: l.actions.map(a => projectActionForMobile(a, mobilePlaybookIds, scrubber)),
    doneTodayActions: l.doneTodayActions.map(a => projectActionForMobile(a, mobilePlaybookIds, scrubber)),
    pulseCards: l.pulseCards.map(c => {
      const clean = scrubCardForMobile(c, scrubber, mobilePlaybookIds);
      return {
        ...clean,
        sourceKind: c.sourceKind,
        sourceId: c.sourceId,
        sourceName: scrubMobileText(c.sourceName, scrubber) ?? '',
        groupId: c.groupId,
        ...(c.stale ? { stale: true } : {}),
        ...(c.degraded ? { degraded: true } : {}),
      };
    }),
    activeProjects: [...l.activeProjects],
    backlog: { ...l.backlog },
  }));
  const personalActions: ButlerActionView[] = (snap.personalActions ?? []).map(a =>
    projectActionForMobile(a, mobilePlaybookIds, scrubber),
  );
  const personalDoneToday: ButlerActionView[] = (snap.personalDoneToday ?? []).map(a =>
    projectActionForMobile(a, mobilePlaybookIds, scrubber),
  );

  // Counted for the user, but their playbook is not allowed on mobile, so the schedule itself is filtered out below
  const hiddenMissedCount = snap.schedules.filter(
    s => s.missed && !s.missed.dismissed && !mobilePlaybookIds.has(s.playbookId),
  ).length;
  const jarvis = projectJarvisForMobile(snap.jarvis, mobilePlaybookIds, s => scrubMobileText(s, scrubber), hiddenMissedCount);

  return {
    configured: snap.configured,
    assistantName: scrubMobileText(snap.assistantName, scrubber) ?? '贾维斯',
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
    schedules: snap.schedules
      .filter(s => mobilePlaybookIds.has(s.playbookId))
      .map(s => ({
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
    runs: snap.runs.map(r => projectRunForMobile(r, scrubber, mobilePlaybookIds)),
    pendingApprovals: snap.pendingApprovals.map(a => projectApprovalForMobile(a, scrubber)),
    locks: [], // internal repo locks omitted on mobile
    quotaPools: snap.quotaPools,
    briefing,
    briefingGenerating: snap.briefingGenerating,
    briefingAiEnabled: snap.briefingAiEnabled,
    briefingProvider: snap.briefingProvider,
    todos,
    projectSignals,
    lanes,
    personalActions,
    personalDoneToday,
    ...(jarvis ? { jarvis } : {}),
    ideaCaptureEnabled: snap.ideaCaptureEnabled,
    updatedAt: snap.updatedAt,
  };
}

// ---- Template rendering for cli_session playbooks (strictly validated params only) ----

function renderCliPromptTemplate(
  template: string,
  params: Record<string, unknown>,
  project?: Project,
  originCardItem?: { title: string; subtitle?: string },
): string {
  const vars: Record<string, string> = {};
  for (const [k, v] of Object.entries(params)) {
    vars[k] = String(v);
  }
  if (project) {
    vars.projectName = project.name;
    vars.projectId = project.id;
  }
  vars.cardItemKey = originCardItem?.title ?? '';
  vars.originTitle = originCardItem?.title ?? '';
  vars.originSubtitle = originCardItem?.subtitle ?? '';
  const hasExplicitOriginVar = /\{\{\s*(?:cardItemKey|originTitle|originSubtitle)\s*\}\}/.test(template);
  const rendered = template.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (_, key: string) =>
    Object.hasOwn(vars, key) ? vars[key] : '',
  );
  if (originCardItem?.title && !hasExplicitOriginVar && !rendered.includes(originCardItem.title)) {
    const suffix = originCardItem.subtitle
      ? `\n\n【触发卡片事项】${originCardItem.title}（${originCardItem.subtitle}）`
      : `\n\n【触发卡片事项】${originCardItem.title}`;
    return `${rendered}${suffix}`;
  }
  return rendered;
}

// ---- Cockpit Controller ----

export interface CockpitControllerOptions {
  stateDir: string;
  getProjects: () => readonly Project[];
  getTasks?: () => readonly Task[];
  getSessions?: () => readonly SessionInfo[];
  getCards?: () => readonly Card[];
  getActivity?: () => Record<string, SessionActivity>;
  getGitMap?: () => Record<string, GitInfo | null>;
  getQuotas: () => Partial<Record<AgentKind, QuotaInfo>>;
  getAvailableAgents?: () => readonly AgentKind[];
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
  let workbenchSyncTimer: ReturnType<typeof setTimeout> | null = null;

  const scheduleBroadcast = () => {
    if (broadcastTimer) return;
    broadcastTimer = setTimeout(() => {
      broadcastTimer = null;
      opts.broadcastCockpit(snapshot());
    }, 60);
    broadcastTimer.unref?.();
  };

  const notifyWorkbenchChanged = () => {
    if (!config.hasCockpitConfig) return;
    if (workbenchSyncTimer) return;
    workbenchSyncTimer = setTimeout(() => {
      workbenchSyncTimer = null;
      scheduleBroadcast();
    }, 280);
    workbenchSyncTimer.unref?.();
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

  const todos = new ButlerTodoStore(opts.stateDir);
  const groupOverrides = new CockpitGroupOverrideStore(opts.stateDir);
  const signals = new ButlerSignalCollector();
  const briefings = new ButlerBriefingManager(opts.stateDir);
  const jarvisSnoozes = new JarvisSnoozeStore(opts.stateDir);
  const jarvisProbes = new JarvisSiteProbeManager({ onChange: scheduleBroadcast, now });
  const services = new CockpitServiceManager({
    stateDir: opts.stateDir,
    onChange: scheduleBroadcast,
    now,
  });

  // Startup crash recovery (Step A/B/C)
  const recovered = runs.recoverOnStartup();
  scheduler.applyOrphanedClaims(recovered.orphanedSlots);

  if (opts.startTimers !== false) {
    // Launch declarative companion services (from cockpit.json or <stateDir>/plugins/*/manifest.json)
    if (config.services.length > 0) {
      services.syncConfigs(config.services);
    }
    if (config.hasCockpitConfig) {
      scheduler.start(15_000);
      setTimeout(() => {
        if (config.connectors.some(c => c.enabled)) {
          void connectors.refreshAll({ force: false });
        }
        void signals.refreshGitCommits(opts.getProjects()).then(changed => {
          if (changed) scheduleBroadcast();
        });
      }, 1500).unref?.();
    }
  }

  function buildBriefingContext(curNow: number): {
    ctx: BriefingContext;
    grouping: ReturnType<typeof buildProjectGrouping>;
    runList: ReturnType<typeof runs.listRuns>;
    allCards: CockpitCardView[];
    pendingApprovals: CockpitApprovalView[];
    quotaPools: CockpitQuotaPoolView[];
    playbooksView: CockpitPlaybookView[];
    schedulesView: CockpitScheduleView[];
  } {
    const projects = opts.getProjects();
    const tasks = opts.getTasks?.() ?? [];
    const sessions = opts.getSessions?.() ?? [];
    const cards = opts.getCards?.() ?? [];
    const activity = opts.getActivity?.() ?? {};
    const gitMap = opts.getGitMap?.() ?? {};
    const grouping = buildProjectGrouping(projects, config, groupOverrides.get());
    const { date: todayDate } = formatDatePartsInTz(curNow, config.timezone);

    // Reconcile cli_session runs against live Task -> current Session & auto-close linked todos
    runs.reconcileCliSessionRuns(tasks, sessions, curNow);
    const allRuns = runs.getAllRuns();
    const approvedTaskEvents = new Map<string, number>();
    for (const t of tasks) {
      if (t.phase === 'approved' || t.phase === 'archived') {
        approvedTaskEvents.set(t.id, t.phaseSince);
      }
    }
    const succeededScriptRunEvents = new Map<string, number>();
    for (const r of allRuns) {
      if (r.kind === 'script' && r.status === 'succeeded') {
        succeededScriptRunEvents.set(r.runId, r.finishedAt ?? r.createdAt);
      }
    }
    todos.autoCloseByLinks({ approvedTaskEvents, succeededScriptRunEvents, now: curNow });

    const projectByCanon = new Map<string, Project>();
    for (const p of projects) {
      const c = canonicalPath(p.path);
      projectByCanon.set(c, p);
      const primary = config.aliasToPrimaryPath.get(c);
      if (primary && !projectByCanon.has(primary)) projectByCanon.set(primary, p);
    }
    const projectById = new Map(projects.map(p => [p.id, p]));
    const taskById = new Map(tasks.map(t => [t.id, t]));
    const sessById = new Map(sessions.map(s => [s.id, s]));

    // Build lookup of today's or still-active runs by actionKey & (playbookId + projectId)
    const todayRunsByActionKey = new Map<string, CockpitRunRecord[]>();
    const todayRunsByPbProject = new Map<string, CockpitRunRecord[]>();
    for (const r of allRuns) {
      const rDate = formatDatePartsInTz(r.startedAt ?? r.createdAt, config.timezone).date;
      const isRelevant = rDate === todayDate || r.status === 'running' || r.status === 'awaiting_approval' || r.status === 'approved_executing';
      if (!isRelevant) continue;
      const ak = r.actionKey ?? computeActionKey(r.playbookId, r.projectId, r.origin?.cardItemKey);
      const list = todayRunsByActionKey.get(ak) ?? [];
      list.push(r);
      todayRunsByActionKey.set(ak, list);
      if (r.projectId) {
        const pk = `${r.playbookId}::${r.projectId}`;
        const plist = todayRunsByPbProject.get(pk) ?? [];
        plist.push(r);
        todayRunsByPbProject.set(pk, plist);
      }
    }

    const resolveRunLiveState = (
      r: CockpitRunRecord,
    ): { state: ButlerLiveState; badge: string; tone: 'info' | 'warn' | 'ok' | 'danger'; taskId?: string; sessionId?: string } => {
      if (r.kind === 'cli_session' && r.linkedTaskId) {
        const t = taskById.get(r.linkedTaskId);
        const s = t?.sessionId ? sessById.get(t.sessionId) : r.linkedSessionId ? sessById.get(r.linkedSessionId) : undefined;
        // Task phase approved/archived is authoritative business completion even if PTY stays open
        if (t?.phase === 'approved' || t?.phase === 'archived') {
          return {
            state: 'done',
            badge: '今日已完成',
            tone: 'ok',
            taskId: t.id,
            ...(t.sessionId ? { sessionId: t.sessionId } : {}),
          };
        }
        if (s && s.status !== 'exited') {
          if (s.status === 'needs_you') {
            return { state: 'needs_you', badge: '需要你', tone: 'warn', taskId: t?.id ?? r.linkedTaskId, sessionId: s.id };
          }
          if (s.status === 'working' || s.status === 'starting') {
            return { state: 'running', badge: '进行中', tone: 'info', taskId: t?.id ?? r.linkedTaskId, sessionId: s.id };
          }
        }
        if (t?.phase === 'review') {
          return {
            state: 'review',
            badge: '待验收',
            tone: 'warn',
            taskId: t.id,
            ...(t.sessionId ? { sessionId: t.sessionId } : {}),
          };
        }
        if (s && s.status !== 'exited') {
          return { state: 'running', badge: '进行中', tone: 'info', taskId: t?.id ?? r.linkedTaskId, sessionId: s.id };
        }
      }
      if (r.status === 'running' || r.status === 'claimed' || r.status === 'approved_executing') {
        return { state: 'running', badge: '进行中', tone: 'info', ...(r.linkedTaskId ? { taskId: r.linkedTaskId } : {}), ...(r.linkedSessionId ? { sessionId: r.linkedSessionId } : {}) };
      }
      if (r.status === 'awaiting_approval') {
        return { state: 'needs_you', badge: '待审批', tone: 'warn', ...(r.linkedTaskId ? { taskId: r.linkedTaskId } : {}) };
      }
      if (r.status === 'succeeded') {
        return { state: 'done', badge: '今日已完成', tone: 'ok', ...(r.linkedTaskId ? { taskId: r.linkedTaskId } : {}), ...(r.linkedSessionId ? { sessionId: r.linkedSessionId } : {}) };
      }
      if (r.status === 'failed' || r.status === 'timed_out' || r.status === 'stalled' || r.status === 'unknown_outcome') {
        return { state: 'failed', badge: '异常', tone: 'danger', ...(r.linkedTaskId ? { taskId: r.linkedTaskId } : {}) };
      }
      return { state: 'idle', badge: '待开局', tone: 'warn' };
    };

    const pickBestRun = (candidates: CockpitRunRecord[] | undefined): CockpitRunRecord | undefined => {
      if (!candidates || candidates.length === 0) return undefined;
      // Prefer active (needs_you / running / review) over done over failed; newest first
      const rank = (r: CockpitRunRecord): number => {
        const st = resolveRunLiveState(r).state;
        if (st === 'needs_you') return 5;
        if (st === 'running') return 4;
        if (st === 'review') return 3;
        if (st === 'done') return 2;
        if (st === 'failed') return 1;
        return 0;
      };
      return [...candidates].sort((a, b) => rank(b) - rank(a) || b.createdAt - a.createdAt)[0];
    };

    const resolveItemProjectId = (item: { projectId?: string; projectPath?: string }): string | undefined => {
      if (item.projectId && projectById.has(item.projectId)) return item.projectId;
      if (item.projectPath) {
        const canon = canonicalPath(item.projectPath);
        const p = projectByCanon.get(canon) ?? projectByCanon.get(config.aliasToPrimaryPath.get(canon) ?? '');
        if (p) return p.id;
      }
      return undefined;
    };

    const runList = runs.listRuns(30);
    const rawRunCards: CockpitCardView[] = [];
    const seenPlaybooks = new Set<string>();
    const disabledSchedIds = new Set(config.schedules.filter(s => !s.enabled).map(s => s.id));
    const enabledSchedPlaybooks = new Set(config.schedules.filter(s => s.enabled).map(s => s.playbookId));
    const disabledSchedPlaybooks = new Set(config.schedules.filter(s => !s.enabled).map(s => s.playbookId));
    const RUN_CARD_MAX_AGE_MS = 36 * 3600_000;
    const DISABLED_MANUAL_RUN_MAX_AGE_MS = 6 * 3600_000;
    for (const r of runList) {
      if ((r.status === 'succeeded' || r.status === 'awaiting_approval') && r.cards?.length && !seenPlaybooks.has(r.playbookId)) {
        if (r.status !== 'awaiting_approval') {
          const ageMs = curNow - (r.finishedAt ?? r.createdAt);
          if (r.trigger.scheduleId && disabledSchedIds.has(r.trigger.scheduleId)) continue;
          if (disabledSchedPlaybooks.has(r.playbookId) && !enabledSchedPlaybooks.has(r.playbookId)) {
            if (r.trigger.source === 'scheduler' || ageMs > DISABLED_MANUAL_RUN_MAX_AGE_MS) continue;
          }
          if (ageMs > RUN_CARD_MAX_AGE_MS) continue;
        }
        seenPlaybooks.add(r.playbookId);
        for (const c of r.cards) {
          rawRunCards.push({
            ...c,
            sourceKind: 'run',
            sourceId: r.runId,
            sourceName: r.playbookName,
            playbookId: r.playbookId,
            groupId: c.groupId ?? r.groupId ?? 'ungrouped',
            updatedAt: c.updatedAt ?? r.finishedAt ?? r.createdAt,
          });
        }
      }
    }
    const dedupedRawCards = dedupeCockpitCards([...rawRunCards, ...connectors.getCards()]);
    // Count (suggestedPlaybookId, projectId) globally across ALL cards so sibling items in different cards never cross-light
    const globalPbProjCounts = new Map<string, number>();
    for (const card of dedupedRawCards) {
      const spId = card.suggestedPlaybook?.playbookId;
      if (!spId || !card.items?.length) continue;
      for (const item of card.items) {
        const pid = resolveItemProjectId(item);
        if (pid) {
          const key = `${spId}::${pid}`;
          globalPbProjCounts.set(key, (globalPbProjCounts.get(key) ?? 0) + 1);
        }
      }
    }

    const overlayCardLiveStatus = (card: CockpitCardView): CockpitCardView => {
      if (!card.items || card.items.length === 0) return card;
      let changed = false;
      const suggestedPbId = card.suggestedPlaybook?.playbookId;
      const nextItems = card.items.map(item => {
        const pid = resolveItemProjectId(item);
        // Exact Run/ActionKey binding: fallback to pb::project ONLY when (pb, pid) is globally unique across ALL cards
        let matchedRun: CockpitRunRecord | undefined;
        if (suggestedPbId) {
          const exactKey = computeActionKey(suggestedPbId, pid, item.title);
          const pbProjKey = pid && globalPbProjCounts.get(`${suggestedPbId}::${pid}`) === 1 ? `${suggestedPbId}::${pid}` : undefined;
          matchedRun =
            pickBestRun(todayRunsByActionKey.get(exactKey)) ??
            (pbProjKey ? pickBestRun(todayRunsByPbProject.get(pbProjKey)) : undefined);
        }
        if (matchedRun) {
          const live = resolveRunLiveState(matchedRun);
          if (live.state !== 'idle') {
            changed = true;
            const badge = live.state === 'done' ? '今日已跑' : live.badge;
            return {
              ...item,
              ...(pid ? { projectId: pid } : {}),
              ...(live.sessionId ? { sessionId: live.sessionId } : {}),
              liveStatus: live.state === 'failed' ? undefined : live.state,
              badge,
              tone: live.tone,
            };
          }
        }
        if (pid && item.projectId !== pid) {
          changed = true;
          return { ...item, projectId: pid };
        }
        return item;
      });
      if (!changed) return card;
      const nextMetrics = card.metrics?.map(m => {
        if (m.label === '待开局') {
          const pending = nextItems.filter(it => it.badge === '待开局').length;
          return { ...m, value: String(pending), tone: pending === 0 ? ('ok' as const) : ('warn' as const) };
        }
        return m;
      });
      return { ...card, items: nextItems, ...(nextMetrics ? { metrics: nextMetrics } : {}) };
    };

    const allCards = dedupedRawCards.map(overlayCardLiveStatus);
    const pendingApprovals = runs.listPendingApprovals().map(toApprovalView);
    const quotaPools = buildQuotaPoolsView(opts.getQuotas(), curNow);
    const playbooksView = config.playbooks.map(toPlaybookView);
    const schedulesView = scheduler.listScheduleViews();
    const projectSignals = signals.collectSnapshot({
      projects,
      tasks,
      sessions,
      gitMap,
      projectLinks: grouping.projectLinks,
      now: curNow,
    });
    const todoList = todos.list(todayDate);

    return {
      grouping,
      runList,
      allCards,
      pendingApprovals,
      quotaPools,
      playbooksView,
      schedulesView,
      ctx: {
        now: curNow,
        config,
        projects,
        tasks,
        sessions,
        cards,
        activity,
        projectLinks: grouping.projectLinks,
        projectSignals,
        connectorCards: allCards,
        pendingApprovals,
        schedules: schedulesView,
        playbooks: playbooksView,
        quotaPools,
        todos: todoList,
      },
    };
  }

  function snapshot(): CockpitSnapshot {
    const curNow = now();
    const built = buildBriefingContext(curNow);
    const extraWarnings: string[] = [...runtimeWarnings];
    if (config.compiledMemory?.enabled) {
      const codexDev = readCodexUserDeveloperInstructions();
      if (codexDev.status === 'unparseable') {
        const w = `Codex 编译记忆注入已降级跳过（${codexDev.reason}）；Claude 与 agy 仍正常注入`;
        if (!extraWarnings.includes(w)) extraWarnings.push(w);
      }
    }
    const briefing = briefings.getCurrent(built.ctx);
    const { lanes, personalActions, personalDoneToday } = buildThemeLanes({
      curNow,
      timezone: config.timezone,
      groups: built.grouping.groups,
      projectLinks: built.grouping.projectLinks,
      projects: built.ctx.projects,
      tasks: built.ctx.tasks,
      sessions: built.ctx.sessions,
      cards: built.allCards,
      playbooks: built.playbooksView,
      todos: built.ctx.todos,
      suggestions: briefing.suggestions,
      projectSignals: built.ctx.projectSignals,
      allRuns: runs.getAllRuns(),
    });

    const missedCount = built.schedulesView.filter(s => s.missed && !s.missed.dismissed).length;
    const stalledRunIds = new Set(
      built.runList.filter(r => r.status === 'unknown_outcome' || r.status === 'stalled').map(r => r.runId),
    );
    const lockViews = locks.listLockViews();
    // A tainted lock whose run is already listed as stalled is the same incident
    const orphanTaintedLockCount = lockViews.filter(l => l.state === 'tainted' && !stalledRunIds.has(l.runId)).length;
    const sessById = new Map(built.ctx.sessions.map(s => [s.id, s]));
    // Same rows the overview lists: live conversations waiting for a reply, plus fresh deliveries awaiting acceptance
    const needsYouTaskCount = built.ctx.tasks.filter(t => {
      if (t.roomId) return false;
      if (t.phase === 'active') return Boolean(t.sessionId && sessById.get(t.sessionId)?.status === 'needs_you');
      return isActionableReview(t, built.ctx.tasks, sessById, false) && curNow - t.phaseSince <= STALE_REVIEW_MS;
    }).length;
    const jarvis = buildJarvisSnapshot({
      now: curNow,
      timezone: config.timezone,
      config,
      projects: built.ctx.projects,
      tasks: built.ctx.tasks,
      sessions: built.ctx.sessions,
      projectLinks: built.grouping.projectLinks,
      cards: built.allCards,
      connectorCards: connectors.getCards(),
      playbooks: built.playbooksView,
      allRuns: runs.getAllRuns(),
      pendingApprovalCount: built.pendingApprovals.length,
      missedScheduleCount: missedCount,
      stalledRunCount: stalledRunIds.size,
      orphanTaintedLockCount,
      needsYouTaskCount,
      probeManager: jarvisProbes,
      snoozeStore: jarvisSnoozes,
    });

    return {
      configured: config.hasCockpitConfig,
      assistantName: config.assistant.name,
      ...(config.configError ? { configError: config.configError } : {}),
      configWarnings: [...config.warnings, ...extraWarnings],
      timezone: config.timezone,
      hasProjectGroups: built.grouping.hasProjectGroups,
      groups: built.grouping.groups,
      projectLinks: built.grouping.projectLinks,
      connectors: connectors.getStatuses(),
      cards: built.allCards,
      playbooks: built.playbooksView,
      schedules: built.schedulesView,
      runs: built.runList.map(toRunView),
      pendingApprovals: built.pendingApprovals,
      locks: lockViews,
      plugins: buildPluginViews(),
      quotaPools: built.quotaPools,
      briefing,
      briefingGenerating: briefings.isGenerating(),
      briefingAiEnabled: config.assistant.briefingAiEnabled,
      briefingProvider: config.assistant.briefingAgent,
      todos: [...built.ctx.todos],
      projectSignals: built.ctx.projectSignals,
      lanes,
      personalActions,
      personalDoneToday,
      jarvis,
      ideaCaptureEnabled: true,
      updatedAt: curNow,
    };
  }

  function buildThemeLanes(args: {
    curNow: number;
    timezone: string;
    groups: CockpitSnapshot['groups'];
    projectLinks: CockpitSnapshot['projectLinks'];
    projects: readonly Project[];
    tasks: readonly Task[];
    sessions: readonly SessionInfo[];
    cards: readonly CockpitCardView[];
    playbooks: readonly CockpitPlaybookView[];
    todos: readonly ButlerTodoItem[];
    suggestions: readonly ButlerSuggestion[];
    projectSignals: Record<string, ButlerProjectSignal>;
    allRuns: readonly CockpitRunRecord[];
  }): {
    lanes: ButlerLaneView[];
    personalActions: ButlerActionView[];
    personalDoneToday: ButlerActionView[];
  } {
    const { date: todayDate } = formatDatePartsInTz(args.curNow, args.timezone);
    const projectById = new Map(args.projects.map(p => [p.id, p]));
    const taskById = new Map(args.tasks.map(t => [t.id, t]));
    const sessById = new Map(args.sessions.map(s => [s.id, s]));
    const pbById = new Map(args.playbooks.map(p => [p.id, p]));
    const groupIdSet = new Set(args.groups.map(g => g.id));

    // Index today's / active runs by id, actionKey, and playbook::project
    const runById = new Map(args.allRuns.map(r => [r.runId, r]));
    const todayRunsByActionKey = new Map<string, CockpitRunRecord[]>();
    const todayRunsByPbProj = new Map<string, CockpitRunRecord[]>();
    for (const r of args.allRuns) {
      const rDate = formatDatePartsInTz(r.startedAt ?? r.createdAt, args.timezone).date;
      const isRelevant =
        rDate === todayDate ||
        r.status === 'running' ||
        r.status === 'awaiting_approval' ||
        r.status === 'approved_executing';
      if (!isRelevant) continue;
      const ak = r.actionKey ?? computeActionKey(r.playbookId, r.projectId, r.origin?.cardItemKey);
      const list = todayRunsByActionKey.get(ak) ?? [];
      list.push(r);
      todayRunsByActionKey.set(ak, list);
      if (r.projectId) {
        const pk = `${r.playbookId}::${r.projectId}`;
        const plist = todayRunsByPbProj.get(pk) ?? [];
        plist.push(r);
        todayRunsByPbProj.set(pk, plist);
      }
    }

    const computeRunLive = (
      r: CockpitRunRecord,
    ): { liveState: ButlerLiveState; liveBadge?: string; taskId?: string; sessionId?: string; runId: string; updatedAt: number } => {
      if (r.kind === 'cli_session' && r.linkedTaskId) {
        const t = taskById.get(r.linkedTaskId);
        const s = t?.sessionId ? sessById.get(t.sessionId) : r.linkedSessionId ? sessById.get(r.linkedSessionId) : undefined;
        if (t?.phase === 'approved' || t?.phase === 'archived') {
          return { liveState: 'done', liveBadge: '今日已完成', taskId: t.id, ...(t.sessionId ? { sessionId: t.sessionId } : {}), runId: r.runId, updatedAt: t.phaseSince };
        }
        if (s && s.status !== 'exited') {
          if (s.status === 'needs_you') {
            return { liveState: 'needs_you', liveBadge: '需要你', taskId: t?.id ?? r.linkedTaskId, sessionId: s.id, runId: r.runId, updatedAt: s.statusSince };
          }
          if (s.status === 'working' || s.status === 'starting') {
            return { liveState: 'running', liveBadge: '进行中', taskId: t?.id ?? r.linkedTaskId, sessionId: s.id, runId: r.runId, updatedAt: s.statusSince };
          }
        }
        if (t?.phase === 'review') {
          return { liveState: 'review', liveBadge: '待验收', taskId: t.id, ...(t.sessionId ? { sessionId: t.sessionId } : {}), runId: r.runId, updatedAt: t.phaseSince };
        }
        if (s && s.status !== 'exited') {
          return { liveState: 'running', liveBadge: '进行中', taskId: t?.id ?? r.linkedTaskId, sessionId: s.id, runId: r.runId, updatedAt: s.statusSince };
        }
      }
      if (r.status === 'running' || r.status === 'claimed' || r.status === 'approved_executing') {
        return { liveState: 'running', liveBadge: '进行中', ...(r.linkedTaskId ? { taskId: r.linkedTaskId } : {}), ...(r.linkedSessionId ? { sessionId: r.linkedSessionId } : {}), runId: r.runId, updatedAt: r.startedAt ?? r.createdAt };
      }
      if (r.status === 'awaiting_approval') {
        return { liveState: 'needs_you', liveBadge: '待审批', runId: r.runId, updatedAt: r.createdAt };
      }
      if (r.status === 'succeeded') {
        return { liveState: 'done', liveBadge: '今日已完成', ...(r.linkedTaskId ? { taskId: r.linkedTaskId } : {}), ...(r.linkedSessionId ? { sessionId: r.linkedSessionId } : {}), runId: r.runId, updatedAt: r.finishedAt ?? r.createdAt };
      }
      if (r.status === 'failed' || r.status === 'timed_out' || r.status === 'stalled' || r.status === 'unknown_outcome') {
        return { liveState: 'failed', liveBadge: '运行异常', runId: r.runId, updatedAt: r.finishedAt ?? r.createdAt };
      }
      return { liveState: 'idle', runId: r.runId, updatedAt: r.createdAt };
    };

    const pickLatestRun = (list: CockpitRunRecord[] | undefined): CockpitRunRecord | undefined => {
      if (!list || list.length === 0) return undefined;
      const rank = (r: CockpitRunRecord): number => {
        const s = computeRunLive(r).liveState;
        if (s === 'needs_you') return 5;
        if (s === 'running') return 4;
        if (s === 'review') return 3;
        if (s === 'done') return 2;
        if (s === 'failed') return 1;
        return 0;
      };
      return [...list].sort((a, b) => rank(b) - rank(a) || b.createdAt - a.createdAt)[0];
    };

    const resolveGroupForTodo = (t: ButlerTodoItem): string => {
      if (t.groupId && groupIdSet.has(t.groupId)) return t.groupId;
      if (t.projectId) {
        const g = args.projectLinks[t.projectId]?.groupId;
        if (g && groupIdSet.has(g)) return g;
      }
      if (t.playbookId) {
        const pb = pbById.get(t.playbookId);
        if (pb?.groupId && groupIdSet.has(pb.groupId)) return pb.groupId;
      }
      return 'personal';
    };

    const laneActionsMap = new Map<string, ButlerActionView[]>();
    const laneDoneMap = new Map<string, ButlerActionView[]>();
    const coveredActionKeys = new Set<string>();
    const personalActions: ButlerActionView[] = [];
    const personalDoneToday: ButlerActionView[] = [];

    const pushAction = (groupId: string, action: ButlerActionView, isDoneToday: boolean) => {
      if (groupId === 'personal' || !groupIdSet.has(groupId)) {
        if (isDoneToday) personalDoneToday.push(action);
        else personalActions.push(action);
        return;
      }
      const target = isDoneToday ? laneDoneMap : laneActionsMap;
      const arr = target.get(groupId) ?? [];
      arr.push(action);
      target.set(groupId, arr);
    };

    // 1. Todos (open + done today)
    for (const t of args.todos) {
      if (t.status === 'dismissed' || t.status === 'snoozed') continue;
      const updatedToday = formatDatePartsInTz(t.updatedAt, args.timezone).date === todayDate;
      if (t.status === 'done' && !updatedToday) continue;

      const groupId = resolveGroupForTodo(t);
      const proj = t.projectId ? projectById.get(t.projectId) : undefined;
      const pb = t.playbookId ? pbById.get(t.playbookId) : undefined;
      const actionKey = t.links?.actionKey ?? (t.playbookId ? computeActionKey(t.playbookId, t.projectId) : undefined);

      let liveState: ButlerLiveState = t.status === 'done' ? 'done' : 'idle';
      let liveBadge: string | undefined = t.status === 'done' ? (t.closedBy === 'auto' ? '已自动完成' : '今日已完成') : undefined;
      let linkedTaskId = t.links?.taskId;
      let linkedSessionId = t.links?.sessionId;
      let linkedRunId = t.links?.runId;

      if (t.status === 'open') {
        const linkedRun =
          (linkedRunId ? runById.get(linkedRunId) : undefined) ??
          (actionKey ? pickLatestRun(todayRunsByActionKey.get(actionKey)) : undefined);
        if (linkedRun) {
          const live = computeRunLive(linkedRun);
          // If the user explicitly reopened this todo (manualOverrideAt), ignore historical completed/failed runs from before the reopen!
          const staleClosedAfterReopen =
            Boolean(t.manualOverrideAt) &&
            (live.liveState === 'done' || live.liveState === 'failed' || live.liveState === 'idle') &&
            live.updatedAt <= t.manualOverrideAt!;
          if (!staleClosedAfterReopen && live.liveState !== 'idle') {
            liveState = live.liveState;
            liveBadge = live.liveBadge;
            linkedRunId = live.runId;
            if (live.taskId) linkedTaskId = live.taskId;
            if (live.sessionId) linkedSessionId = live.sessionId;
          } else if (staleClosedAfterReopen) {
            linkedRunId = undefined;
            linkedTaskId = undefined;
            linkedSessionId = undefined;
          }
        } else if (linkedTaskId) {
          const task = taskById.get(linkedTaskId);
          const sess = task?.sessionId ? sessById.get(task.sessionId) : undefined;
          if (sess && sess.status === 'needs_you') {
            liveState = 'needs_you';
            liveBadge = '需要你';
            linkedSessionId = sess.id;
          } else if (sess && (sess.status === 'working' || sess.status === 'starting')) {
            liveState = 'running';
            liveBadge = '进行中';
            linkedSessionId = sess.id;
          } else if (task?.phase === 'review') {
            liveState = 'review';
            liveBadge = '待验收';
            linkedSessionId = task.sessionId ?? linkedSessionId;
          }
        }
      }

      if (actionKey) coveredActionKeys.add(actionKey);
      const act: ButlerActionView = {
        id: `todo:${t.id}`,
        kind: 'todo',
        groupId,
        title: t.title,
        ...(proj ? { subtitle: proj.name } : {}),
        ...(t.note ? { note: t.note } : {}),
        priority: t.priority,
        liveState,
        ...(liveBadge ? { liveBadge } : {}),
        ...(t.projectId ? { projectId: t.projectId } : {}),
        ...(proj ? { projectName: proj.name } : {}),
        ...(t.playbookId ? { playbookId: t.playbookId } : {}),
        ...(pb ? { playbookLabel: pb.name } : {}),
        ...(t.playbookParams ? { playbookParams: t.playbookParams } : {}),
        todoId: t.id,
        ...(actionKey ? { actionKey } : {}),
        ...(linkedTaskId ? { linkedTaskId } : {}),
        ...(linkedSessionId ? { linkedSessionId } : {}),
        ...(linkedRunId ? { linkedRunId } : {}),
        ...(t.closedBy ? { closedBy: t.closedBy } : {}),
        updatedAt: t.updatedAt,
      };
      pushAction(groupId, act, t.status === 'done');
    }

    // 2. Deduplicated routine actions from pulse cards (count (pb, pid) globally across ALL cards to prevent cross-card aliasing)
    const globalRoutinePbProjCounts = new Map<string, number>();
    for (const c of args.cards) {
      if (c.degraded || !c.suggestedPlaybook) continue;
      const pb = pbById.get(c.suggestedPlaybook.playbookId);
      if (!pb) continue;
      const items = (c.items ?? []).filter(it => (it.projectId || it.projectPath) && (it.badge === '待开局' || it.liveStatus));
      for (const it of items) {
        if (it.projectId) {
          const k = `${pb.id}::${it.projectId}`;
          globalRoutinePbProjCounts.set(k, (globalRoutinePbProjCounts.get(k) ?? 0) + 1);
        }
      }
    }

    for (const c of args.cards) {
      if (c.degraded || !c.suggestedPlaybook) continue;
      const pb = pbById.get(c.suggestedPlaybook.playbookId);
      if (!pb) continue;
      const cardGroupId = groupIdSet.has(c.groupId) ? c.groupId : groupIdSet.has(pb.groupId) ? pb.groupId : 'personal';

      const actionableItems = (c.items ?? []).filter(it => (it.projectId || it.projectPath) && (it.badge === '待开局' || it.liveStatus));
      if (actionableItems.length > 0) {
        for (const it of actionableItems) {
          const pid = it.projectId;
          const proj = pid ? projectById.get(pid) : undefined;
          const itemGroupId =
            pid && args.projectLinks[pid]?.groupId && groupIdSet.has(args.projectLinks[pid]!.groupId)
              ? args.projectLinks[pid]!.groupId
              : cardGroupId;
          const itemHash = hashItemKey(it.title);
          const ak = computeActionKey(pb.id, pid, it.title);
          const isGloballyUniquePbProj = Boolean(pid && globalRoutinePbProjCounts.get(`${pb.id}::${pid}`) === 1);
          const pbProjKey = isGloballyUniquePbProj ? `${pb.id}::${pid}` : undefined;
          // Only deduplicate against exact ak (or pbProjKey when (pb, pid) is globally unique across all cards)
          if (coveredActionKeys.has(ak) || (pbProjKey && coveredActionKeys.has(pbProjKey))) continue;
          coveredActionKeys.add(ak);

          const matchedRun =
            pickLatestRun(todayRunsByActionKey.get(ak)) ??
            (pbProjKey ? pickLatestRun(todayRunsByPbProj.get(pbProjKey)) : undefined);
          let liveState: ButlerLiveState = 'idle';
          let liveBadge: string | undefined = it.badge;
          let linkedTaskId: string | undefined;
          let linkedSessionId: string | undefined = it.sessionId;
          let linkedRunId: string | undefined;

          if (matchedRun) {
            const live = computeRunLive(matchedRun);
            liveState = live.liveState;
            liveBadge = live.liveBadge;
            linkedTaskId = live.taskId;
            linkedSessionId = live.sessionId;
            linkedRunId = live.runId;
          } else if (it.liveStatus) {
            liveState = it.liveStatus;
          }

          const act: ButlerActionView = {
            id: `routine:${c.id}:${pid ? `${pid}_${itemHash.slice(0, 6)}` : `item_${itemHash}`}`,
            kind: 'routine',
            groupId: itemGroupId,
            title: `${it.title} · ${c.suggestedPlaybook.label}`,
            ...(it.subtitle ? { subtitle: it.subtitle } : {}),
            priority: c.severity === 'warn' || c.severity === 'urgent' ? 'high' : 'normal',
            liveState,
            ...(liveBadge ? { liveBadge: pid ? liveBadge : `${liveBadge ?? '待开局'} · 未纳管` } : {}),
            ...(pid ? { projectId: pid } : {}),
            ...(proj ? { projectName: proj.name } : {}),
            ...(pid ? { playbookId: pb.id, playbookLabel: c.suggestedPlaybook.label, playbookParams: { ...(c.suggestedPlaybook.params ?? {}), projectId: pid } } : {}),
            cardId: c.id,
            cardItemKey: `h_${itemHash}`,
            actionKey: ak,
            ...(linkedTaskId ? { linkedTaskId } : {}),
            ...(linkedSessionId ? { linkedSessionId } : {}),
            ...(linkedRunId ? { linkedRunId } : {}),
            updatedAt: c.updatedAt,
          };
          pushAction(itemGroupId, act, liveState === 'done');
        }
      } else {
        const paramProjectId =
          typeof c.suggestedPlaybook.params?.projectId === 'string' ? c.suggestedPlaybook.params.projectId : undefined;
        const ak = computeActionKey(pb.id, paramProjectId);
        if (coveredActionKeys.has(ak)) continue;
        coveredActionKeys.add(ak);

        const matchedRun =
          pickLatestRun(todayRunsByActionKey.get(ak)) ??
          (paramProjectId ? pickLatestRun(todayRunsByPbProj.get(`${pb.id}::${paramProjectId}`)) : undefined);
        const live = matchedRun ? computeRunLive(matchedRun) : null;
        const liveState: ButlerLiveState = live?.liveState ?? 'idle';
        const proj = paramProjectId ? projectById.get(paramProjectId) : undefined;
        const act: ButlerActionView = {
          id: `routine:${c.id}:${pb.id}`,
          kind: 'routine',
          groupId: cardGroupId,
          title: c.title,
          subtitle: c.summary,
          priority: c.severity === 'warn' || c.severity === 'urgent' ? 'high' : 'normal',
          liveState,
          ...(live?.liveBadge ? { liveBadge: live.liveBadge } : {}),
          ...(paramProjectId ? { projectId: paramProjectId } : {}),
          ...(proj ? { projectName: proj.name } : {}),
          playbookId: pb.id,
          playbookLabel: c.suggestedPlaybook.label,
          ...(c.suggestedPlaybook.params ? { playbookParams: c.suggestedPlaybook.params } : {}),
          cardId: c.id,
          actionKey: ak,
          ...(live?.taskId ? { linkedTaskId: live.taskId } : {}),
          ...(live?.sessionId ? { linkedSessionId: live.sessionId } : {}),
          ...(live?.runId ? { linkedRunId: live.runId } : {}),
          updatedAt: c.updatedAt,
        };
        pushAction(cardGroupId, act, liveState === 'done');
      }
    }

    // 3. Open non-regurgitative briefing suggestions -> routed to their theme (or personal)
    for (const s of args.suggestions) {
      if (s.status !== 'open') continue;
      let groupId = 'personal';
      if (s.projectId && args.projectLinks[s.projectId]?.groupId && groupIdSet.has(args.projectLinks[s.projectId]!.groupId)) {
        groupId = args.projectLinks[s.projectId]!.groupId;
      } else if (s.suggestedPlaybook?.playbookId) {
        const pb = pbById.get(s.suggestedPlaybook.playbookId);
        if (pb?.groupId && groupIdSet.has(pb.groupId)) groupId = pb.groupId;
      }
      const proj = s.projectId ? projectById.get(s.projectId) : undefined;
      const ak = s.suggestedPlaybook ? computeActionKey(s.suggestedPlaybook.playbookId, s.projectId) : undefined;
      if (ak && coveredActionKeys.has(ak)) continue;

      const act: ButlerActionView = {
        id: `suggestion:${s.id}`,
        kind: 'suggestion',
        groupId,
        title: s.title,
        subtitle: s.rationale,
        priority: s.category === 'risk' || s.category === 'focus' ? 'high' : 'normal',
        liveState: 'idle',
        liveBadge: s.category === 'risk' ? '风险提醒' : s.category === 'focus' ? '聚焦建议' : '方向建议',
        ...(s.projectId ? { projectId: s.projectId } : {}),
        ...(proj ? { projectName: proj.name } : {}),
        ...(s.suggestedPlaybook ? { playbookId: s.suggestedPlaybook.playbookId, playbookLabel: s.suggestedPlaybook.label } : {}),
        ...(s.suggestedPlaybook?.params ? { playbookParams: s.suggestedPlaybook.params } : {}),
        suggestionId: s.id,
        ...(ak ? { actionKey: ak } : {}),
      };
      pushAction(groupId, act, false);
    }

    // Sort helper: needs_you > running > review > high-priority idle > normal idle > suggestion
    const actionRank = (a: ButlerActionView): number => {
      if (a.liveState === 'needs_you') return 60;
      if (a.liveState === 'running') return 50;
      if (a.liveState === 'review') return 45;
      if (a.liveState === 'failed') return 42;
      let base = a.kind === 'todo' ? 30 : a.kind === 'routine' ? 20 : 10;
      if (a.priority === 'high') base += 5;
      return base;
    };

    const lanes: ButlerLaneView[] = args.groups.map((g, idx) => {
      const actions = (laneActionsMap.get(g.id) ?? []).sort((a, b) => actionRank(b) - actionRank(a) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
      const doneTodayActions = (laneDoneMap.get(g.id) ?? []).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
      const pulseCards = args.cards.filter(c => c.groupId === g.id);

      const groupPidSet = new Set(g.projectIds);
      let needsYouCount = 0;
      let runningCount = 0;
      let staleReviewCount = 0;
      let dirtyRepoCount = 0;

      for (const t of args.tasks) {
        if (!groupPidSet.has(t.projectId) || t.roomId) continue;
        const s = t.sessionId ? sessById.get(t.sessionId) : undefined;
        if (s && s.status === 'needs_you') needsYouCount += 1;
        else if (s && (s.status === 'working' || s.status === 'starting')) runningCount += 1;
        if (isActionableReview(t, args.tasks, sessById, false) && args.curNow - t.phaseSince > STALE_REVIEW_MS) {
          staleReviewCount += 1;
        }
      }
      for (const a of actions) {
        if (a.liveState === 'running' && !a.linkedTaskId) runningCount += 1;
        // Approval cards are already counted in the global Decision Bar; only count interactive needs_you here
        if (a.liveState === 'needs_you' && !a.linkedTaskId && a.liveBadge !== '待审批') needsYouCount += 1;
      }

      const activeProjects = g.projectIds
        .filter(pid => {
          const sig = args.projectSignals[pid];
          if (!sig) return false;
          if ((sig.dirtyCount ?? 0) > 0) dirtyRepoCount += 1;
          const recentCommit = Boolean(sig.lastCommitAt && args.curNow - sig.lastCommitAt <= 7 * 86400_000);
          return sig.activeTaskCount > 0 || sig.needsAttentionCount > 0 || Boolean(sig.blocker) || recentCommit || (sig.dirtyCount ?? 0) > 0;
        })
        .sort((a, b) => (args.projectSignals[b]?.activeScore ?? 0) - (args.projectSignals[a]?.activeScore ?? 0));

      const openActions = actions.length;
      const doneToday = doneTodayActions.length;
      const summaryParts: string[] = [];
      if (needsYouCount > 0) summaryParts.push(`${needsYouCount} 项需要你`);
      if (runningCount > 0) summaryParts.push(`${runningCount} 项进行中`);
      if (openActions > 0) summaryParts.push(`${openActions} 项待办/例行`);
      if (doneToday > 0) summaryParts.push(`今日已完成 ${doneToday}`);
      if (summaryParts.length === 0) {
        if (activeProjects.length > 0) summaryParts.push(`${activeProjects.length} 个活跃项目，暂无新行动`);
        else summaryParts.push(`${g.projectIds.length} 个项目，今天安静`);
      }

      const hasWork = needsYouCount > 0 || runningCount > 0 || openActions > 0 || pulseCards.some(c => c.severity === 'warn' || c.severity === 'urgent' || c.degraded);
      const collapsedByDefault = !hasWork && idx > 0;

      return {
        groupId: g.id,
        name: g.name,
        order: g.order,
        summary: summaryParts.join(' · '),
        collapsedByDefault,
        counts: {
          needsYou: needsYouCount,
          running: runningCount,
          openActions,
          doneToday,
          activeProjects: activeProjects.length,
        },
        actions,
        doneTodayActions,
        pulseCards,
        activeProjects,
        backlog: {
          staleReviewCount,
          dirtyRepoCount,
        },
      };
    });

    // Ensure pulse cards whose groupId doesn't match any configured track (or when projectsRegistry is unconfigured)
    // are NEVER dropped from Desktop/Mobile views: synthesize a visible fallback lane!
    const claimedCardKeys = new Set<string>();
    for (const l of lanes) {
      for (const c of l.pulseCards) claimedCardKeys.add(`${c.sourceKind}:${c.sourceId}:${c.id}`);
    }
    const orphanCards = args.cards.filter(c => !claimedCardKeys.has(`${c.sourceKind}:${c.sourceId}:${c.id}`));
    if (orphanCards.length > 0) {
      const orphanCardIds = new Set(orphanCards.map(c => c.id));
      const orphanActions: ButlerActionView[] = [];
      const orphanDone: ButlerActionView[] = [];
      for (let i = personalActions.length - 1; i >= 0; i--) {
        if (personalActions[i].cardId && orphanCardIds.has(personalActions[i].cardId!)) {
          orphanActions.unshift(personalActions.splice(i, 1)[0]);
        }
      }
      for (let i = personalDoneToday.length - 1; i >= 0; i--) {
        if (personalDoneToday[i].cardId && orphanCardIds.has(personalDoneToday[i].cardId!)) {
          orphanDone.unshift(personalDoneToday.splice(i, 1)[0]);
        }
      }
      const ungroupedActiveProjects =
        args.groups.length === 0
          ? args.projects
              .map(p => p.id)
              .filter(pid => {
                const sig = args.projectSignals[pid];
                if (!sig) return false;
                const recentCommit = Boolean(sig.lastCommitAt && args.curNow - sig.lastCommitAt <= 7 * 86400_000);
                return sig.activeTaskCount > 0 || sig.needsAttentionCount > 0 || Boolean(sig.blocker) || recentCommit || (sig.dirtyCount ?? 0) > 0;
              })
              .sort((a, b) => (args.projectSignals[b]?.activeScore ?? 0) - (args.projectSignals[a]?.activeScore ?? 0))
          : [];
      const sumParts: string[] = [];
      if (orphanActions.length > 0) sumParts.push(`${orphanActions.length} 项待办/例行`);
      if (orphanCards.length > 0) sumParts.push(`${orphanCards.length} 条脉搏`);
      if (orphanDone.length > 0) sumParts.push(`今日已完成 ${orphanDone.length}`);
      const fallbackGroupId = groupIdSet.has('ungrouped') ? '__ungrouped_pulses__' : 'ungrouped';
      lanes.push({
        groupId: fallbackGroupId,
        name: args.groups.length === 0 ? '今日脉搏与行动' : '其他脉搏',
        order: 999,
        summary: sumParts.join(' · ') || '实时脉搏',
        collapsedByDefault: false,
        counts: {
          needsYou: orphanActions.filter(a => a.liveState === 'needs_you' && a.liveBadge !== '待审批').length,
          running: orphanActions.filter(a => a.liveState === 'running').length,
          openActions: orphanActions.length,
          doneToday: orphanDone.length,
          activeProjects: ungroupedActiveProjects.length,
        },
        actions: orphanActions.sort((a, b) => actionRank(b) - actionRank(a) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0)),
        doneTodayActions: orphanDone,
        pulseCards: orphanCards,
        activeProjects: ungroupedActiveProjects,
        backlog: { staleReviewCount: 0, dirtyRepoCount: 0 },
      });
    }

    personalActions.sort((a, b) => actionRank(b) - actionRank(a) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    personalDoneToday.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));

    return { lanes, personalActions, personalDoneToday };
  }

  function checkQuotaGuardForPlaybook(pb: CockpitPlaybookConfig, effectiveAgent: AgentKind, forceOnLowQuota: boolean): void {
    if (!pb.quotaGuard || forceOnLowQuota) return;
    const pools = buildQuotaPoolsView(opts.getQuotas(), now());
    const targetPool = pb.quotaGuard.agent === effectiveAgent ? pb.quotaGuard.pool : undefined;
    const match = pools.find(
      p => p.agent === effectiveAgent && (!targetPool || p.pool === targetPool),
    );
    if (!match || match.expired) return;
    if (match.usedPercent >= pb.quotaGuard.maxUsedPercent) {
      throw new CockpitRunError(
        409,
        `${match.poolLabel} 额度已用 ${Math.round(match.usedPercent)}%（阈值 ${pb.quotaGuard.maxUsedPercent}%），建议换选其他 Agent 或延后；如仍需启动请二次确认`,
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
        code === 'action-already-running' ||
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
        code === 'invalid-agent' ||
        code === 'invalid-project' ||
        code === 'invalid-batch-items' ||
        code === 'batch-cli-only' ||
        code === 'duplicate-project' ||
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

  const MAX_BATCH_TRIGGER_ITEMS = 12;

  function resolveValidatedCliAgent(pb: CockpitPlaybookConfig, rawOverride: unknown): AgentKind {
    const rawAgentOverride = typeof rawOverride === 'string' && rawOverride.trim() ? rawOverride.trim() : undefined;
    if (!rawAgentOverride) return pb.agent as AgentKind;
    const available = opts.getAvailableAgents?.();
    const allowedSet = new Set<string>(
      available && available.length > 0 ? available : ['claude', 'codex', 'agy', 'pi', 'fake'],
    );
    if (pb.agent) allowedSet.add(pb.agent);
    if (!allowedSet.has(rawAgentOverride)) {
      throw new CockpitRunError(400, `当前工作台未启用或不支持该 Agent：${rawAgentOverride}`, 'invalid-agent');
    }
    return rawAgentOverride as AgentKind;
  }

  function resolveVerifiedOriginCardItem(
    origin?: CockpitRunOrigin,
  ): { title: string; subtitle?: string } | undefined {
    const cardId = origin?.cardId?.trim();
    const itemKey = origin?.cardItemKey?.trim();
    if (!cardId || !itemKey) return undefined;
    // Strictly allowlist against server-side card pool (connectors + recent succeeded/awaiting_approval runs)
    // so untrusted HTTP/mobile callers cannot inject arbitrary text into CLI prompts via origin.cardItemKey.
    const candidates: Array<{ id: string; items?: ReadonlyArray<{ title: string; subtitle?: string }> }> = [
      ...connectors.getCards(),
    ];
    for (const r of runs.listRuns(30)) {
      if ((r.status === 'succeeded' || r.status === 'awaiting_approval') && r.cards?.length) {
        candidates.push(...r.cards);
      }
    }
    for (const card of candidates) {
      if (card.id !== cardId || !card.items?.length) continue;
      const match = card.items.find(it => it.title === itemKey);
      if (match) {
        return {
          title: match.title,
          ...(match.subtitle ? { subtitle: match.subtitle } : {}),
        };
      }
    }
    return undefined;
  }

  function launchCliSessionPlaybookItem(args: {
    pb: CockpitPlaybookConfig;
    launchAgent: AgentKind;
    validatedParams: Record<string, unknown>;
    project: Project;
    origin?: CockpitRunOrigin;
    idempotencyKey: string;
    source: 'desktop' | 'mobile';
    actorId: string;
    recordAudit?: boolean;
  }): CockpitRunRecord {
    const { pb, launchAgent, validatedParams, project, origin } = args;
    // Verify origin todo still targets this project (if user switched project in modal, do NOT cross-bind old todo!)
    const originTodo = origin?.todoId ? todos.findById(origin.todoId) : undefined;
    const originMatchesProject = !originTodo?.projectId || originTodo.projectId === project.id;
    const effectiveOrigin: CockpitRunOrigin | undefined = origin
      ? originMatchesProject
        ? origin
        : { kind: 'launcher' }
      : undefined;
    // Always compute authoritative actionKey server-side from validated (playbookId, projectId, cardItemKey)
    const actionKey = computeActionKey(pb.id, project.id, effectiveOrigin?.cardItemKey);
    const existingActive = runs.findActiveRunByActionKey(actionKey);
    if (existingActive) {
      throw new CockpitRunError(409, '该事项已在运行中，无需重复发车', 'action-already-running', {
        runId: existingActive.runId,
        ...(args.source === 'desktop' && existingActive.linkedSessionId
          ? { sessionId: existingActive.linkedSessionId }
          : {}),
      });
    }
    const verifiedCardItem = resolveVerifiedOriginCardItem(effectiveOrigin);
    const prompt = renderCliPromptTemplate(pb.promptTemplate || '', validatedParams, project, verifiedCardItem);
    // Only reuse playbook's default model when running on its default agent (avoid cross-family model mismatch)
    const launchModel = launchAgent === pb.agent ? pb.model : undefined;
    const taskTitle = verifiedCardItem?.title
      ? `${pb.name} · ${verifiedCardItem.title}`.slice(0, 80)
      : `${pb.name} · ${project.name}`.slice(0, 80);
    // Goes through createTask -> SessionManager.spawn (enforces bidirectional repo lock guard!)
    const created = opts.createTask({
      projectId: project.id,
      agent: launchAgent,
      ...(launchModel ? { model: launchModel } : {}),
      title: taskTitle,
      prompt,
    });
    const runId = `run_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
    const tsNow = now();
    const run: CockpitRunRecord = {
      version: 1,
      runId,
      playbookId: pb.id,
      playbookName: pb.name,
      kind: 'cli_session',
      riskLevel: pb.riskLevel,
      lockMode: 'none',
      trigger: {
        source: args.source,
        actorId: args.actorId,
        idempotencyKey: args.idempotencyKey,
      },
      ...(effectiveOrigin ? { origin: effectiveOrigin } : {}),
      actionKey,
      params: validatedParams,
      groupId: pb.groupId,
      projectId: project.id,
      status: 'running',
      linkedTaskId: created.task.id,
      linkedSessionId: created.session.id,
      createdAt: tsNow,
      startedAt: tsNow,
      summary: `已启动 ${launchAgent} 交互会话（${project.name}）`,
    };
    runs.saveRun(run);
    if (effectiveOrigin?.todoId) {
      todos.linkExecution(effectiveOrigin.todoId, {
        runId: run.runId,
        taskId: created.task.id,
        sessionId: created.session.id,
        actionKey,
      });
    }
    if (args.recordAudit !== false) {
      runs.appendAudit({
        actor: args.actorId,
        source: args.source,
        action: 'playbook_cli_triggered',
        ok: true,
        runId: run.runId,
        playbookId: pb.id,
      });
    }
    return run;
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
    const origin = parseRunOrigin(input.body.origin);
    const effectiveAgent: AgentKind | undefined =
      pb.kind === 'cli_session' ? resolveValidatedCliAgent(pb, input.body.agent) : undefined;
    const validProjectIds = new Set(opts.getProjects().map(p => p.id));
    const validatedParams = validatePlaybookParams(pb, rawParams, validProjectIds);

    return runWithIdempotency({
      method: 'POST',
      pathname: `/api/cockpit/playbooks/${pb.id}/trigger`,
      idempotencyKeyHeader: input.idempotencyKeyHeader,
      normalizedBody: {
        playbookId: pb.id,
        params: validatedParams,
        ...(effectiveAgent ? { agent: effectiveAgent } : {}),
        confirmed,
        forceOnLowQuota,
        ...(origin ? { origin } : {}),
      },
      execute: () => {
        if (pb.riskLevel === 'write-local' && !confirmed) {
          throw new CockpitRunError(409, '该剧本会改动本地工作区，请先二次确认（confirmed: true）', 'confirmation-required');
        }
        if (pb.kind === 'cli_session') {
          const launchAgent = (effectiveAgent ?? pb.agent) as AgentKind;
          checkQuotaGuardForPlaybook(pb, launchAgent, forceOnLowQuota);
          const pid = typeof validatedParams.projectId === 'string' ? validatedParams.projectId : opts.getProjects()[0]?.id ?? '';
          const project = opts.getProjects().find(p => p.id === pid);
          if (!project) throw new CockpitRunError(400, 'cli_session 剧本需要有效的目标项目', 'invalid-project');
          // Reconcile cli_session runs right before conflict check so exited/deleted tasks immediately release actionKey
          runs.reconcileCliSessionRuns(opts.getTasks?.() ?? [], opts.getSessions?.() ?? [], now());
          const run = launchCliSessionPlaybookItem({
            pb,
            launchAgent,
            validatedParams,
            project,
            origin,
            idempotencyKey: String(input.idempotencyKeyHeader),
            source: input.source,
            actorId: input.actorId,
            recordAudit: true,
          });
          scheduleBroadcast();
          return { statusCode: 202, body: { run: toRunView(run) }, runId: run.runId };
        }

        const paramPid = typeof validatedParams.projectId === 'string' ? validatedParams.projectId : undefined;
        const originTodo = origin?.todoId ? todos.findById(origin.todoId) : undefined;
        const originMatchesProject = !paramPid || !originTodo?.projectId || originTodo.projectId === paramPid;
        const effectiveOrigin: CockpitRunOrigin | undefined = origin
          ? originMatchesProject
            ? origin
            : { kind: 'launcher' }
          : undefined;
        // Always compute authoritative actionKey server-side from validated params
        const actionKey = computeActionKey(pb.id, paramPid, effectiveOrigin?.cardItemKey);
        const existingActive = runs.findActiveRunByActionKey(actionKey);
        if (existingActive) {
          throw new CockpitRunError(409, '该剧本已在运行中，请等待当前运行完成', 'action-already-running', {
            runId: existingActive.runId,
          });
        }
        const run = runs.startScriptRun({
          playbook: pb,
          params: validatedParams,
          trigger: {
            source: input.source,
            actorId: input.actorId,
            idempotencyKey: String(input.idempotencyKeyHeader),
          },
          origin: effectiveOrigin,
          actionKey,
        });
        if (effectiveOrigin?.todoId) {
          todos.linkExecution(effectiveOrigin.todoId, {
            runId: run.runId,
            actionKey,
          });
        }
        runs.appendAudit({
          actor: input.actorId,
          source: input.source,
          action: 'playbook_script_triggered',
          ok: true,
          runId: run.runId,
          playbookId: pb.id,
        });
        scheduleBroadcast();
        return { statusCode: 202, body: { run: toRunView(run) }, runId: run.runId };
      },
    });
  }

  function triggerPlaybookBatch(input: {
    playbookId: string;
    body: Record<string, unknown>;
    idempotencyKeyHeader: unknown;
    source: 'desktop' | 'mobile';
    actorId: string;
  }): { statusCode: number; body: CockpitBatchTriggerResponse; replayed: boolean } {
    const pb = config.playbooksById.get(input.playbookId);
    if (!pb) throw new CockpitRunError(404, `剧本不存在：${input.playbookId}`, 'playbook-not-found');
    if (pb.approvalOnly || pb.riskLevel === 'external') {
      throw new CockpitRunError(403, '该剧本仅允许经审批卡校验通过后触发，禁止直接调用', 'playbook-forbidden');
    }
    if (input.source === 'mobile' && !pb.allowMobile) {
      throw new CockpitRunError(403, '该剧本未对手机端开放', 'playbook-forbidden');
    }
    if (pb.kind !== 'cli_session') {
      throw new CockpitRunError(400, '批量发车仅支持交互会话（cli_session）剧本', 'batch-cli-only');
    }

    const rawItems = input.body.items;
    if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > MAX_BATCH_TRIGGER_ITEMS) {
      throw new CockpitRunError(
        400,
        `批量发车每次需选择 1～${MAX_BATCH_TRIGGER_ITEMS} 个目标项目`,
        'invalid-batch-items',
      );
    }

    const confirmed = input.body.confirmed === true;
    const forceOnLowQuota = input.body.forceOnLowQuota === true;
    const batchDefaultAgent = resolveValidatedCliAgent(pb, input.body.agent);
    const allProjects = opts.getProjects();
    const projectById = new Map(allProjects.map(p => [p.id, p]));
    const validProjectIds = new Set(projectById.keys());

    const seenProjects = new Set<string>();
    const preparedItems: Array<{
      project: Project;
      launchAgent: AgentKind;
      validatedParams: Record<string, unknown>;
      origin?: CockpitRunOrigin;
    }> = [];

    for (const rawEntry of rawItems) {
      if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
        throw new CockpitRunError(400, '批量发车条目格式无效', 'invalid-batch-items');
      }
      const entry = rawEntry as Record<string, unknown>;
      const rawParams = entry.params && typeof entry.params === 'object' ? entry.params : {};
      const validatedParams = validatePlaybookParams(pb, rawParams, validProjectIds);
      const pid = typeof validatedParams.projectId === 'string' ? validatedParams.projectId : '';
      const project = pid ? projectById.get(pid) : undefined;
      if (!project) {
        throw new CockpitRunError(400, '批量发车每一项都需要有效的目标项目（projectId）', 'invalid-project');
      }
      if (seenProjects.has(project.id)) {
        throw new CockpitRunError(400, `批量发车包含重复项目：${project.name}`, 'duplicate-project');
      }
      seenProjects.add(project.id);
      const launchAgent = entry.agent !== undefined && entry.agent !== ''
        ? resolveValidatedCliAgent(pb, entry.agent)
        : batchDefaultAgent;
      const origin = parseRunOrigin(entry.origin);
      preparedItems.push({ project, launchAgent, validatedParams, ...(origin ? { origin } : {}) });
    }

    return runWithIdempotency({
      method: 'POST',
      pathname: `/api/cockpit/playbooks/${pb.id}/trigger-batch`,
      idempotencyKeyHeader: input.idempotencyKeyHeader,
      normalizedBody: {
        playbookId: pb.id,
        agent: batchDefaultAgent,
        confirmed,
        forceOnLowQuota,
        items: preparedItems.map(it => ({
          projectId: it.project.id,
          agent: it.launchAgent,
          params: it.validatedParams,
          ...(it.origin ? { origin: it.origin } : {}),
        })),
      },
      execute: () => {
        if (pb.riskLevel === 'write-local' && !confirmed) {
          throw new CockpitRunError(409, '该剧本会改动本地工作区，请先二次确认（confirmed: true）', 'confirmation-required');
        }
        // Pre-check quota for EVERY distinct selected agent BEFORE launching any session
        const distinctAgents = new Set<AgentKind>(preparedItems.map(it => it.launchAgent));
        for (const ag of distinctAgents) {
          checkQuotaGuardForPlaybook(pb, ag, forceOnLowQuota);
        }
        runs.reconcileCliSessionRuns(opts.getTasks?.() ?? [], opts.getSessions?.() ?? [], now());

        const results: CockpitBatchTriggerItemResult[] = [];
        let startedCount = 0;
        let skippedCount = 0;
        let failedCount = 0;

        for (let i = 0; i < preparedItems.length; i++) {
          const item = preparedItems[i];
          try {
            const run = launchCliSessionPlaybookItem({
              pb,
              launchAgent: item.launchAgent,
              validatedParams: item.validatedParams,
              project: item.project,
              origin: item.origin,
              idempotencyKey: `${String(input.idempotencyKeyHeader)}#${i}`,
              source: input.source,
              actorId: input.actorId,
              recordAudit: true,
            });
            startedCount++;
            results.push({
              projectId: item.project.id,
              projectName: item.project.name,
              agent: item.launchAgent,
              status: 'started',
              run: toRunView(run),
              ...(input.source === 'desktop' && run.linkedSessionId ? { sessionId: run.linkedSessionId } : {}),
            });
          } catch (e) {
            const code = (e as { code?: string }).code;
            const message = (e as Error).message || '发车失败';
            if (code === 'action-already-running') {
              const sid = (e as CockpitRunError).extra?.sessionId;
              skippedCount++;
              results.push({
                projectId: item.project.id,
                projectName: item.project.name,
                agent: item.launchAgent,
                status: 'skipped',
                code,
                message,
                ...(input.source === 'desktop' && typeof sid === 'string' ? { sessionId: sid } : {}),
              });
            } else {
              failedCount++;
              results.push({
                projectId: item.project.id,
                projectName: item.project.name,
                agent: item.launchAgent,
                status: 'failed',
                ...(code ? { code } : {}),
                message,
              });
            }
          }
        }

        runs.appendAudit({
          actor: input.actorId,
          source: input.source,
          action: 'playbook_batch_triggered',
          ok: startedCount > 0 || failedCount === 0,
          playbookId: pb.id,
          detail: `started=${startedCount}, skipped=${skippedCount}, failed=${failedCount}`,
        });
        scheduleBroadcast();
        const body: CockpitBatchTriggerResponse = {
          playbookId: pb.id,
          startedCount,
          skippedCount,
          failedCount,
          results,
        };
        return { statusCode: startedCount > 0 ? 202 : 200, body };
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
    if (input.source === 'mobile' && !pb.allowMobile) {
      throw new CockpitRunError(403, '该定时任务绑定的剧本未对手机端开放', 'playbook-forbidden');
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

  function buildPluginViews(): CockpitPluginView[] {
    const svcById = new Map(services.listStatuses().map(s => [s.id, s]));
    return config.plugins
      .filter(p => p.enabled)
      .map(p => {
        const st = p.serviceId ? svcById.get(p.serviceId) : undefined;
        return {
          id: p.id,
          name: p.name,
          ...(p.shortName ? { shortName: p.shortName } : {}),
          ...(p.quiet ? { quiet: true } : {}),
          ...(p.description ? { description: p.description } : {}),
          icon: p.icon,
          order: p.order,
          url: p.url,
          startMode: p.startMode,
          hasService: Boolean(p.serviceId),
          ...(st
            ? {
                serviceState: st.state,
                serviceManaged: st.managed,
                serviceRestarts: st.restarts,
                ...(st.lastError ? { serviceError: st.lastError } : {}),
              }
            : {}),
        };
      });
  }

  function getAllowedPluginFrameOrigins(): string[] {
    const set = new Set<string>();
    for (const p of config.plugins) {
      if (p.enabled && p.origin) set.add(p.origin);
    }
    return [...set];
  }

  async function startPlugin(id: string): Promise<CockpitSnapshot> {
    const plugin = config.plugins.find(p => p.id === id && p.enabled);
    if (!plugin) throw new CockpitRunError(404, `本地插件不存在或未启用：${id}`, 'plugin-not-found');
    if (plugin.serviceId) {
      await services.startService(plugin.serviceId);
    }
    const next = snapshot();
    opts.broadcastCockpit(next);
    return next;
  }

  async function restartPlugin(id: string): Promise<CockpitSnapshot> {
    const plugin = config.plugins.find(p => p.id === id && p.enabled);
    if (!plugin) throw new CockpitRunError(404, `本地插件不存在或未启用：${id}`, 'plugin-not-found');
    if (plugin.serviceId) {
      await services.restartService(plugin.serviceId);
    }
    const next = snapshot();
    opts.broadcastCockpit(next);
    return next;
  }

  function reloadConfig(): CockpitSnapshot {
    config = loadCockpitConfig(opts.stateDir);
    runtimeWarnings.length = 0;
    locks.updateAliases(config.aliasToPrimaryPath);
    connectors.setConfigs(config.connectors);
    if (opts.startTimers !== false) {
      services.syncConfigs(config.services);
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

  async function refreshBriefing(reqOpts: {
    forceAi?: boolean;
    refreshData?: boolean;
    source: 'desktop' | 'mobile';
    actorId: string;
    beforeAi?: () => void;
  }): Promise<CockpitSnapshot> {
    if (reqOpts.refreshData) {
      await Promise.allSettled([
        connectors.refreshAll({ force: false }),
        signals.refreshGitCommits(opts.getProjects(), now()),
      ]);
    } else {
      await signals.refreshGitCommits(opts.getProjects(), now()).catch(() => {});
    }
    reqOpts.beforeAi?.();
    const built = buildBriefingContext(now());
    scheduleBroadcast();
    await briefings.refresh(built.ctx, { forceAi: Boolean(reqOpts.forceAi) });
    runs.appendAudit({
      actor: reqOpts.actorId,
      source: reqOpts.source,
      action: reqOpts.forceAi ? 'briefing_ai_refresh' : 'briefing_refresh',
      ok: true,
    });
    const snap = snapshot();
    opts.broadcastCockpit(snap);
    return snap;
  }

  function addTodo(reqOpts: { body: Record<string, unknown>; source: 'desktop' | 'mobile'; actorId: string }): { todo: ButlerTodoItem; cockpit: CockpitSnapshot } {
    const b = reqOpts.body ?? {};
    const allowDesktopFields = reqOpts.source === 'desktop';
    const todo = todos.add({
      title: typeof b.title === 'string' ? b.title : '',
      note: typeof b.note === 'string' ? b.note : undefined,
      priority: b.priority === 'high' || b.priority === 'low' ? (b.priority as ButlerTodoPriority) : 'normal',
      groupId: typeof b.groupId === 'string' && b.groupId.trim() ? b.groupId.trim() : undefined,
      projectId: typeof b.projectId === 'string' ? b.projectId : undefined,
      ...(allowDesktopFields && typeof b.playbookId === 'string' ? { playbookId: b.playbookId } : {}),
      ...(allowDesktopFields && b.playbookParams && typeof b.playbookParams === 'object' && !Array.isArray(b.playbookParams)
        ? { playbookParams: b.playbookParams as Record<string, unknown> }
        : {}),
      source: b.source === 'brief' || b.source === 'playbook' ? b.source : 'manual',
    });
    runs.appendAudit({
      actor: reqOpts.actorId,
      source: reqOpts.source,
      action: 'todo_added',
      ok: true,
      detail: todo.title.slice(0, 80),
    });
    const snap = snapshot();
    opts.broadcastCockpit(snap);
    return { todo, cockpit: snap };
  }

  function updateTodo(reqOpts: { id: string; body: Record<string, unknown>; source: 'desktop' | 'mobile'; actorId: string }): { todo: ButlerTodoItem; cockpit: CockpitSnapshot } {
    const b = reqOpts.body ?? {};
    const { date } = formatDatePartsInTz(now(), config.timezone);
    const todo = todos.update(
      reqOpts.id,
      {
        ...(typeof b.title === 'string' ? { title: b.title } : {}),
        ...(typeof b.note === 'string' ? { note: b.note } : {}),
        ...(b.priority === 'high' || b.priority === 'normal' || b.priority === 'low'
          ? { priority: b.priority as ButlerTodoPriority }
          : {}),
        ...(b.status === 'open' || b.status === 'done' || b.status === 'snoozed' || b.status === 'dismissed'
          ? { status: b.status as ButlerTodoStatus }
          : {}),
        ...(typeof b.snoozeUntilDate === 'string' ? { snoozeUntilDate: b.snoozeUntilDate } : {}),
      },
      date,
    );
    const snap = snapshot();
    opts.broadcastCockpit(snap);
    return { todo, cockpit: snap };
  }

  function deleteTodo(reqOpts: { id: string; source: 'desktop' | 'mobile'; actorId: string }): { ok: true; cockpit: CockpitSnapshot } {
    const removed = todos.remove(reqOpts.id);
    if (!removed) throw new CockpitRunError(404, '未找到该待办事项', 'todo-not-found');
    const snap = snapshot();
    opts.broadcastCockpit(snap);
    return { ok: true, cockpit: snap };
  }

  function actOnSuggestion(reqOpts: {
    suggestionId: string;
    body: Record<string, unknown>;
    source: 'desktop' | 'mobile';
    actorId: string;
  }): { suggestion: ButlerSuggestion; todo?: ButlerTodoItem; cockpit: CockpitSnapshot } {
    const action = reqOpts.body?.action;
    if (action !== 'accept_todo' && action !== 'dismiss' && action !== 'snooze') {
      throw new CockpitRunError(400, '无效的建议操作类型（仅支持 accept_todo / dismiss / snooze）', 'invalid-action');
    }
    const built = buildBriefingContext(now());
    const nextStatus: ButlerSuggestion['status'] =
      action === 'accept_todo' ? 'accepted' : action === 'snooze' ? 'snoozed' : 'dismissed';
    const current = briefings.getSuggestion(reqOpts.suggestionId, built.ctx);
    if (!current) throw new CockpitRunError(404, '未找到该方向建议', 'suggestion-not-found');

    // Idempotent guard: if already in target status (e.g. dual-device race or retry), never create duplicate todos
    if (current.status === nextStatus) {
      return { suggestion: current, cockpit: snapshot() };
    }

    // Commit todo creation BEFORE marking suggestion accepted, deduped across restarts via suggestionKey
    let createdTodo: ButlerTodoItem | undefined;
    if (action === 'accept_todo') {
      const briefDate = briefings.getCurrent(built.ctx).date;
      const suggestionKey = `${briefDate}:${reqOpts.suggestionId}`;
      const existing = todos.findBySuggestionKey(suggestionKey);
      if (existing) {
        createdTodo = existing;
      } else {
        const sugGroupId =
          current.projectId && built.grouping.projectLinks[current.projectId]?.groupId
            ? built.grouping.projectLinks[current.projectId]!.groupId
            : current.suggestedPlaybook
              ? config.playbooksById.get(current.suggestedPlaybook.playbookId)?.groupId
              : undefined;
        createdTodo = todos.add({
          title: current.title,
          note: current.rationale,
          priority: current.category === 'risk' || current.category === 'focus' ? 'high' : 'normal',
          source: 'brief',
          suggestionKey,
          ...(sugGroupId ? { groupId: sugGroupId } : {}),
          ...(current.projectId ? { projectId: current.projectId } : {}),
          ...(current.suggestedPlaybook ? { playbookId: current.suggestedPlaybook.playbookId, playbookParams: current.suggestedPlaybook.params } : {}),
        });
      }
    }
    const updated = briefings.updateSuggestionStatus(reqOpts.suggestionId, nextStatus, built.ctx) ?? { ...current, status: nextStatus };
    runs.appendAudit({
      actor: reqOpts.actorId,
      source: reqOpts.source,
      action: `suggestion_${action}`,
      ok: true,
      detail: updated.title.slice(0, 80),
    });
    const snap = snapshot();
    opts.broadcastCockpit(snap);
    return { suggestion: updated, ...(createdTodo ? { todo: createdTodo } : {}), cockpit: snap };
  }

  async function captureIdea(reqOpts: { body: Record<string, unknown>; source: 'desktop' | 'mobile'; actorId: string }) {
    const text = typeof reqOpts.body?.text === 'string' ? reqOpts.body.text : '';
    const res = await captureButlerIdea({
      stateDir: opts.stateDir,
      text,
      actor: reqOpts.actorId,
      config,
    });
    runs.appendAudit({
      actor: reqOpts.actorId,
      source: reqOpts.source,
      action: 'idea_captured',
      ok: true,
      detail: res.storedExternally ? 'external' : 'local',
    });
    return res;
  }

  function createGroup(name: string): CockpitSnapshot {
    const cur = buildProjectGrouping(opts.getProjects(), config, groupOverrides.get());
    const created = groupOverrides.createGroup(name, cur.groups);
    runs.appendAudit({ actor: 'desktop', source: 'desktop', action: 'group_created', ok: true, detail: created.name });
    const snap = snapshot();
    opts.broadcastCockpit(snap);
    return snap;
  }

  function renameGroup(groupId: string, name: string): CockpitSnapshot {
    const cur = buildProjectGrouping(opts.getProjects(), config, groupOverrides.get());
    const renamed = groupOverrides.renameGroup(groupId, name, cur.groups);
    runs.appendAudit({ actor: 'desktop', source: 'desktop', action: 'group_renamed', ok: true, detail: `${groupId}:${renamed.name}` });
    const snap = snapshot();
    opts.broadcastCockpit(snap);
    return snap;
  }

  function deleteGroup(groupId: string): CockpitSnapshot {
    const cur = buildProjectGrouping(opts.getProjects(), config, groupOverrides.get());
    groupOverrides.deleteGroup(groupId, cur.groups);
    runs.appendAudit({ actor: 'desktop', source: 'desktop', action: 'group_deleted', ok: true, detail: groupId });
    const snap = snapshot();
    opts.broadcastCockpit(snap);
    return snap;
  }

  function reorderGroups(groupIds: string[]): CockpitSnapshot {
    const cur = buildProjectGrouping(opts.getProjects(), config, groupOverrides.get());
    groupOverrides.reorderGroups(groupIds, cur.groups);
    runs.appendAudit({ actor: 'desktop', source: 'desktop', action: 'groups_reordered', ok: true });
    const snap = snapshot();
    opts.broadcastCockpit(snap);
    return snap;
  }

  function assignProjectGroup(input: {
    projectId: string;
    groupId: string;
    beforeProjectId?: string;
    afterProjectId?: string;
  }): CockpitSnapshot {
    const project = opts.getProjects().find(p => p.id === input.projectId);
    if (!project) throw new CockpitRunError(404, '未找到该项目', 'project-not-found');
    const cur = buildProjectGrouping(opts.getProjects(), config, groupOverrides.get());
    groupOverrides.assignProject({
      projectId: project.id,
      projectPath: project.path,
      targetGroupId: input.groupId,
      beforeProjectId: input.beforeProjectId,
      afterProjectId: input.afterProjectId,
      currentGroups: cur.groups,
    });
    runs.appendAudit({
      actor: 'desktop',
      source: 'desktop',
      action: 'project_group_assigned',
      ok: true,
      detail: `${project.name}->${input.groupId}`,
    });
    const snap = snapshot();
    opts.broadcastCockpit(snap);
    return snap;
  }

  async function runJarvisProbes(source: 'desktop' | 'mobile' = 'desktop'): Promise<CockpitSnapshot> {
    if (source === 'mobile' && (!config.hasCockpitConfig || Boolean(config.configError))) {
      throw new CockpitRunError(403, '手机端预探未授权或总控配置异常', 'playbook-forbidden');
    }
    const { date: todayDate } = formatDatePartsInTz(now(), config.timezone);
    const grouping = buildProjectGrouping(opts.getProjects(), config, groupOverrides.get());
    const trustedIds = new Set(
      Object.values(grouping.projectLinks)
        .filter(l => Boolean(l.registryId))
        .map(l => l.projectId),
    );
    await jarvisProbes.runAllProbes(opts.getProjects(), todayDate, trustedIds);
    const snap = snapshot();
    opts.broadcastCockpit(snap);
    return snap;
  }

  function snoozeJarvisDecision(input: { id: string; mode: '4h' | 'tomorrow'; severity?: unknown; source: 'desktop' | 'mobile'; actorId: string }): CockpitSnapshot {
    const id = input.id.trim();
    if (!id) throw new CockpitRunError(400, '缺少待延后事项 ID', 'invalid-param');
    const mode = input.mode === '4h' ? '4h' : 'tomorrow';
    try {
      // The level the user was looking at: the row may have got worse on the server since their screen was drawn
      const seen = input.severity;
      const severity =
        seen === 'urgent' || seen === 'warn' || seen === 'info'
          ? seen
          : snapshot().jarvis?.decisions.find(d => d.id === id)?.severity;
      jarvisSnoozes.snooze(id, mode, now(), config.timezone, severity);
    } catch (e) {
      throw new CockpitRunError(500, (e as Error).message || '延后状态写入失败', 'snooze-write-failed');
    }
    runs.appendAudit({
      actor: input.actorId,
      source: input.source,
      action: 'jarvis_decision_snoozed',
      ok: true,
      detail: `${id}:${mode}`,
    });
    const snap = snapshot();
    opts.broadcastCockpit(snap);
    return snap;
  }

  function unsnoozeJarvisDecision(input: { id?: string; source: 'desktop' | 'mobile'; actorId: string }): CockpitSnapshot {
    try {
      jarvisSnoozes.unsnooze(input.id?.trim() || undefined);
    } catch (e) {
      throw new CockpitRunError(500, (e as Error).message || '恢复延后状态失败', 'snooze-write-failed');
    }
    runs.appendAudit({
      actor: input.actorId,
      source: input.source,
      action: 'jarvis_decision_unsnoozed',
      ok: true,
      detail: input.id?.trim() || 'all',
    });
    const snap = snapshot();
    opts.broadcastCockpit(snap);
    return snap;
  }

  function launchJarvisSite(input: {
    projectIds: string[];
    agent?: string; // default for every site not listed in `agents`
    agents?: unknown; // projectId -> CLI, picked per site in the launch list
    launchKeys?: unknown; // projectId -> client key, sent again when the first response got lost
    forceOnLowQuota?: boolean;
    source: 'desktop' | 'mobile';
    actorId: string;
  }): JarvisSiteLaunchResponse {
    const rawIds = [...new Set(input.projectIds.map(x => x.trim()).filter(Boolean))];
    if (rawIds.length === 0) {
      throw new CockpitRunError(400, '请至少指定一个目标项目', 'invalid-project');
    }
    const projects = opts.getProjects();
    const projectById = new Map(projects.map(p => [p.id, p]));
    const { daily } = config.jarvis;
    const dailyPb = config.playbooksById.get(daily.playbookId);
    if (dailyPb && (dailyPb.approvalOnly || dailyPb.riskLevel === 'external')) {
      throw new CockpitRunError(403, `${daily.label}剧本已配置为需审批执行，禁止跳过审批直发`, 'playbook-forbidden');
    }
    // Fail-closed on mobile: require valid cockpit config + cli_session kind + explicit allowMobile on the daily playbook!
    if (input.source === 'mobile') {
      if (
        !config.hasCockpitConfig ||
        Boolean(config.configError) ||
        !dailyPb ||
        dailyPb.kind !== 'cli_session' ||
        !dailyPb.allowMobile
      ) {
        throw new CockpitRunError(403, `手机端${daily.label}发车未授权或总控配置异常`, 'playbook-forbidden');
      }
    }
    const available = opts.getAvailableAgents?.() ?? [];
    const fallbackAgent: AgentKind = (dailyPb?.agent ?? (available.includes('agy') ? 'agy' : available[0]) ?? 'agy') as AgentKind;
    const allowedAgents = new Set<string>(available.length > 0 ? available : ['claude', 'codex', 'agy', 'pi', 'fake']);
    if (dailyPb?.agent) allowedAgents.add(dailyPb.agent);
    const resolveAgent = (raw: unknown): AgentKind | undefined => {
      if (raw === undefined || raw === null || raw === '') return undefined;
      const name = typeof raw === 'string' ? raw.trim() : '';
      if (!allowedAgents.has(name)) {
        throw new CockpitRunError(400, `当前工作台未启用或不支持该 Agent：${name || '无效值'}`, 'invalid-agent');
      }
      return name as AgentKind;
    };
    const defaultAgent: AgentKind = resolveAgent(input.agent) ?? fallbackAgent;
    const perSite = (raw: unknown, label: string, code: string): [string, unknown][] => {
      if (raw === undefined) return [];
      const entries = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? Object.entries(raw) : null;
      if (!entries || entries.some(([pid]) => !rawIds.includes(pid))) throw new CockpitRunError(400, `${label}格式不正确`, code);
      return entries;
    };
    // Every choice is checked before the first site starts, so a bad CLI or a low pool never leaves the batch half launched
    const agentByProject = new Map(rawIds.map(pid => [pid, defaultAgent]));
    for (const [pid, raw] of perSite(input.agents, '按站点指定的 CLI ', 'invalid-agent')) {
      const agent = resolveAgent(raw);
      if (!agent) throw new CockpitRunError(400, '当前工作台未启用或不支持该 Agent：无效值', 'invalid-agent');
      agentByProject.set(pid, agent);
    }
    const launchKeyByProject = new Map<string, string>();
    for (const [pid, raw] of perSite(input.launchKeys, '发车标识', 'invalid-launch-key')) {
      if (typeof raw !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(raw)) {
        throw new CockpitRunError(400, '发车标识无效', 'invalid-launch-key');
      }
      launchKeyByProject.set(pid, raw);
    }
    // Sites this very request already started (its response got lost), whatever became of those sessions since
    const replayByProject = new Map<string, CockpitRunRecord>();
    for (const r of launchKeyByProject.size > 0 ? runs.getAllRuns() : []) {
      if (!r.projectId || r.trigger.source !== input.source || r.trigger.actorId !== input.actorId) continue;
      if (r.trigger.idempotencyKey && launchKeyByProject.get(r.projectId) === r.trigger.idempotencyKey) replayByProject.set(r.projectId, r);
    }
    if (dailyPb) {
      const lowQuota: CockpitRunError[] = [];
      for (const agent of new Set(rawIds.filter(pid => !replayByProject.has(pid)).map(pid => agentByProject.get(pid)!))) {
        try {
          checkQuotaGuardForPlaybook(dailyPb, agent, input.forceOnLowQuota === true);
        } catch (e) {
          if (!(e instanceof CockpitRunError) || e.code !== 'quota-low') throw e;
          lowQuota.push(e);
        }
      }
      if (lowQuota.length > 0) {
        throw new CockpitRunError(409, lowQuota.map(e => e.message).join('；'), 'quota-low', lowQuota[0].extra);
      }
    }

    const curNow = now();
    const tasks = opts.getTasks?.() ?? [];
    const sessions = opts.getSessions?.() ?? [];
    runs.reconcileCliSessionRuns(tasks, sessions, curNow);

    const { date: todayDate } = formatDatePartsInTz(curNow, config.timezone);
    const taskById = new Map(tasks.map(t => [t.id, t]));
    const sessById = new Map(sessions.map(s => [s.id, s]));

    // No cap on how many sites run at once; only the same site is never launched twice while it has a live unapproved session (including review+idle)
    const activeByProject = new Map<string, { taskId?: string; sessionId?: string; runId: string }>();
    for (const r of runs.getAllRuns()) {
      if (r.playbookId !== daily.playbookId && r.playbookId !== 'jarvis-daily-checklist') continue;
      if (!r.projectId) continue;
      let blocksSameSite = false;
      const liveTaskId = r.linkedTaskId;
      let liveSessId = r.linkedSessionId;
      if (r.linkedTaskId) {
        const t = taskById.get(r.linkedTaskId);
        const s = t?.sessionId ? sessById.get(t.sessionId) : r.linkedSessionId ? sessById.get(r.linkedSessionId) : undefined;
        const sessionAlive = Boolean(s && s.status !== 'exited');
        const taskOpen = Boolean(t && t.phase !== 'approved' && t.phase !== 'archived');
        blocksSameSite = Boolean(taskOpen && sessionAlive);
        if (s) liveSessId = s.id;
      } else {
        blocksSameSite = r.status === 'running';
      }
      if (blocksSameSite && !activeByProject.has(r.projectId)) {
        activeByProject.set(r.projectId, {
          taskId: liveTaskId,
          sessionId: liveSessId,
          runId: r.runId,
        });
      }
    }

    const grouping = buildProjectGrouping(projects, config, groupOverrides.get());
    const trustedIds = new Set(
      Object.values(grouping.projectLinks)
        .filter(l => Boolean(l.registryId))
        .map(l => l.projectId),
    );
    const discovered = jarvisProbes.discoverSites(projects, false, trustedIds);
    const discoveredById = new Map(discovered.map(d => [d.projectId, d]));
    const results: JarvisSiteLaunchResultItem[] = [];
    let startedCount = 0;
    let alreadyRunningCount = 0;
    let failedCount = 0;

    for (const pid of rawIds) {
      const launchAgent = agentByProject.get(pid)!;
      const project = projectById.get(pid);
      if (!project) {
        failedCount += 1;
        results.push({
          projectId: pid,
          projectName: pid,
          agent: launchAgent,
          status: 'failed',
          code: 'invalid-project',
          message: '项目不存在或已被移除',
        });
        continue;
      }
      if (input.source === 'mobile' && !discoveredById.has(pid)) {
        failedCount += 1;
        results.push({
          projectId: pid,
          projectName: project.name,
          agent: launchAgent,
          status: 'failed',
          code: 'playbook-forbidden',
          message: `该项目未纳入${daily.label}白名单站点`,
        });
        continue;
      }
      const active = activeByProject.get(pid);
      if (active) {
        alreadyRunningCount += 1;
        results.push({
          projectId: pid,
          projectName: project.name,
          agent: (active.taskId ? taskById.get(active.taskId)?.agent : undefined) ?? launchAgent, // the CLI that is really running
          status: 'already_running',
          ...(active.taskId ? { taskId: active.taskId } : {}),
          ...(input.source === 'desktop' && active.sessionId ? { sessionId: active.sessionId } : {}),
          runId: active.runId,
          message: `该项目的${daily.label}会话已在运行中`,
        });
        continue;
      }
      const replay = replayByProject.get(pid);
      if (replay) {
        const task = replay.linkedTaskId ? taskById.get(replay.linkedTaskId) : undefined;
        const session = replay.linkedSessionId ? sessById.get(replay.linkedSessionId) : undefined;
        alreadyRunningCount += 1;
        results.push({
          projectId: pid,
          projectName: project.name,
          agent: task?.agent ?? launchAgent,
          status: 'already_running',
          ...(task ? { taskId: task.id } : {}),
          ...(input.source === 'desktop' && session ? { sessionId: session.id } : {}),
          runId: replay.runId,
          message: `上次请求已启动该项目的${daily.label}，未重复启动`,
        });
        continue;
      }

      const siteMeta = discoveredById.get(pid);
      const probe = siteMeta ? jarvisProbes.getSiteProbeState(siteMeta, todayDate) : null;
      const probeHintParts: string[] = [];
      if (probe) {
        probeHintParts.push(`L0 探针状态：${probe.status.toUpperCase()}（${probe.summary}）`);
        if (probe.alerts.length > 0) probeHintParts.push(`告警明细：${probe.alerts.slice(0, 3).join('；')}`);
        else if (probe.warnings.length > 0) probeHintParts.push(`提醒明细：${probe.warnings.slice(0, 3).join('；')}`);
        if (probe.dueCheckpoint) probeHintParts.push(`今日到期检查点：${probe.dueCheckpoint}`);
        if (probe.todayRule) probeHintParts.push(`今日节奏：${probe.todayRule}`);
      }
      const promptLines = [
        daily.intro,
        ...(probeHintParts.length > 0 ? [`【贾维斯前置 L0 探针摘要】`, ...probeHintParts] : []),
        daily.rules,
      ];
      const prompt = promptLines.join('\n');
      const playbookId = dailyPb ? dailyPb.id : 'jarvis-daily-checklist';
      const actionKey = computeActionKey(playbookId, pid);
      const taskTitle = `${daily.label} · ${project.name}`.slice(0, 80);

      try {
        const launchModel = dailyPb && launchAgent === dailyPb.agent ? dailyPb.model : undefined;
        const created = opts.createTask({
          projectId: pid,
          agent: launchAgent,
          ...(launchModel ? { model: launchModel } : {}),
          title: taskTitle,
          prompt,
        });
        const runId = `run_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
        const tsNow = now();
        const run: CockpitRunRecord = {
          version: 1,
          runId,
          playbookId,
          playbookName: dailyPb?.name ?? `贾维斯一键${daily.label}`,
          kind: 'cli_session',
          riskLevel: 'write-local',
          lockMode: 'none',
          trigger: {
            source: input.source,
            actorId: input.actorId,
            ...(launchKeyByProject.has(pid) ? { idempotencyKey: launchKeyByProject.get(pid) } : {}),
          },
          origin: { kind: 'routine', actionKey },
          actionKey,
          params: { projectId: pid },
          groupId: dailyPb?.groupId ?? grouping.projectLinks[pid]?.groupId ?? 'ungrouped',
          projectId: pid,
          status: 'running',
          linkedTaskId: created.task.id,
          linkedSessionId: created.session.id,
          createdAt: tsNow,
          startedAt: tsNow,
          summary: `已一键发车 ${launchAgent}（${project.name}）`,
        };
        runs.saveRun(run);
        runs.appendAudit({
          actor: input.actorId,
          source: input.source,
          action: 'jarvis_site_launched',
          ok: true,
          runId,
          playbookId,
          detail: `${project.name}:${launchAgent}`,
        });
        startedCount += 1;
        results.push({
          projectId: pid,
          projectName: project.name,
          agent: launchAgent,
          status: 'started',
          taskId: created.task.id,
          ...(input.source === 'desktop' ? { sessionId: created.session.id } : {}),
          runId,
        });
      } catch (e) {
        failedCount += 1;
        const err = e as Error & { code?: string };
        results.push({
          projectId: pid,
          projectName: project.name,
          agent: launchAgent,
          status: 'failed',
          ...(err.code ? { code: err.code } : {}),
          message: err.message || '启动会话失败',
        });
      }
    }

    if (startedCount > 0) scheduleBroadcast();
    return {
      startedCount,
      alreadyRunningCount,
      failedCount,
      results,
    };
  }

  function forwardCockpitError(err: unknown): { status: number; message: string; code?: string; extra?: Record<string, unknown> } | null {
    if (err instanceof CockpitConfigError) return { status: err.status, message: err.message, code: err.code };
    if (err instanceof CockpitRunError) return { status: err.status, message: err.message, code: err.code, extra: err.extra };
    if (err instanceof CockpitLockError) {
      return { status: err.status, message: err.message, code: err.code, ...(err.lock ? { extra: { lock: err.lock } } : {}) };
    }
    if (err && typeof err === 'object' && typeof (err as { status?: unknown }).status === 'number' && typeof (err as { message?: unknown }).message === 'string') {
      const e = err as { status: number; message: string; code?: string };
      if (e.code === 'invalid-todo' || e.code === 'todo-not-found' || e.code === 'todo-limit-reached' || e.code === 'invalid-idea') {
        return { status: e.status, message: e.message, code: e.code };
      }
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
    services,
    snapshot,
    getRunView,
    getAllowedPluginFrameOrigins,
    startPlugin,
    restartPlugin,
    reloadConfig,
    refreshConnector,
    triggerPlaybook,
    triggerPlaybookBatch,
    catchupSchedule,
    dismissSchedule,
    decideApproval,
    resolveRun,
    releaseLockByHash,
    refreshBriefing,
    addTodo,
    updateTodo,
    deleteTodo,
    actOnSuggestion,
    captureIdea,
    createGroup,
    renameGroup,
    deleteGroup,
    reorderGroups,
    assignProjectGroup,
    runJarvisProbes,
    snoozeJarvisDecision,
    unsnoozeJarvisDecision,
    launchJarvisSite,
    notifyWorkbenchChanged,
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
      if (workbenchSyncTimer) {
        clearTimeout(workbenchSyncTimer);
        workbenchSyncTimer = null;
      }
      scheduler.stop();
      await Promise.allSettled([runs.shutdown(), services.shutdown()]);
    },
  };
}

export type CockpitController = ReturnType<typeof createCockpitController>;
