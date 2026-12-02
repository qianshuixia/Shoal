import fs from 'node:fs';
import path from 'node:path';
import type {
  AgentKind,
  AuditSignatureAction,
  SetAuditActionBody,
  TaskUsageAnomalyCode,
  TaskUsageAnomalySeverity,
  UsageAuditAnomalyGroup,
  UsageAuditCliCoverage,
  UsageAuditReport,
  UsageAuditToolHotspot,
  UsageImpactBreakdown,
} from '../shared/protocol.ts';
import { usageTotal, usageWeightedCost } from '../shared/protocol.ts';
import type { Usage } from './usage.ts';
import { USAGE_DETAIL_DETECTOR_VERSION } from './usageDetail.ts';
import type { UsageDetailAnalyzer } from './usageDetail.ts';

interface CachedAnomalyEntry {
  code: TaskUsageAnomalyCode;
  signature: string;
  severity: TaskUsageAnomalySeverity;
  title: string;
  summary: string;
  suggestion: string;
  agent: AgentKind;
  impactBreakdown: UsageImpactBreakdown;
}

interface CachedToolEntry {
  name: string;
  calls: number;
  errors: number;
  rawTokens: number;
  amplifiedTokens: number;
  agent: AgentKind;
}

interface CachedTaskAudit {
  taskId: string;
  fingerprint: string;
  detectorVersion: number;
  updatedAt: number;
  endedAt?: number | null;
  title: string;
  projectId: string;
  project: string;
  agents: AgentKind[];
  totalTokens: number;
  requests: number;
  peakContextTokens: number;
  availableFiles: number;
  missingFiles: number;
  breakdown: UsageImpactBreakdown;
  deduplicatedImpact: UsageImpactBreakdown;
  anomalies: CachedAnomalyEntry[];
  oversizedTools: CachedToolEntry[];
  errorTools: CachedToolEntry[];
}

interface AuditCacheFile {
  version: 1;
  detectorVersion: number;
  tasks: Record<string, CachedTaskAudit>;
}

export interface UsageAuditQuery {
  days?: number | null;
  projectId?: string | null;
  projectName?: string | null;
  agent?: AgentKind | null;
  limit?: number;
  offset?: number;
  maxRefresh?: number;
}

const MAX_CACHE_ENTRIES = 1_500;
const SEVERITY_ORDER: Record<TaskUsageAnomalySeverity, number> = { high: 0, warn: 1, info: 2 };

function zeroBreakdown(): UsageImpactBreakdown {
  return { uncachedInput: 0, cacheWrite: 0, output: 0, cacheRead: 0, weightedTokens: 0 };
}

function addBreakdown(a: UsageImpactBreakdown, b: UsageImpactBreakdown): void {
  a.uncachedInput += b.uncachedInput;
  a.cacheWrite += b.cacheWrite;
  a.output += b.output;
  a.cacheRead += b.cacheRead;
  a.weightedTokens += b.weightedTokens;
}

function yieldTick(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

function taskFileFingerprint(files: readonly string[]): string {
  const parts: string[] = [];
  for (const f of files) {
    try {
      const st = fs.statSync(f);
      parts.push(`${f}:${st.size}:${Math.trunc(st.mtimeMs)}`);
    } catch {
      parts.push(`${f}:missing`);
    }
  }
  return parts.join('|');
}

function loadCache(filePath: string): AuditCacheFile {
  const empty: AuditCacheFile = { version: 1, detectorVersion: USAGE_DETAIL_DETECTOR_VERSION, tasks: {} };
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<AuditCacheFile>;
    if (
      parsed
      && parsed.version === 1
      && parsed.detectorVersion === USAGE_DETAIL_DETECTOR_VERSION
      && parsed.tasks
      && typeof parsed.tasks === 'object'
    ) {
      return parsed as AuditCacheFile;
    }
  } catch { /* missing or version changed: rebuild incrementally */ }
  return empty;
}

function saveCacheAtomic(filePath: string, data: AuditCacheFile): void {
  try {
    const keys = Object.keys(data.tasks);
    if (keys.length > MAX_CACHE_ENTRIES) {
      keys.sort((a, b) => (data.tasks[b].updatedAt ?? 0) - (data.tasks[a].updatedAt ?? 0));
      const trimmed: Record<string, CachedTaskAudit> = {};
      for (const k of keys.slice(0, MAX_CACHE_ENTRIES)) trimmed[k] = data.tasks[k];
      data.tasks = trimmed;
    }
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
    fs.renameSync(tmp, filePath);
  } catch (e) {
    console.warn(`[usageAudit] 保存审计索引失败：${(e as Error).message}`);
  }
}

export function createUsageAudit(deps: {
  stateDir: string;
  usage: Usage;
  usageDetail: UsageDetailAnalyzer;
  now?: () => number;
}) {
  const now = deps.now ?? Date.now;
  const cacheFile = path.join(deps.stateDir, 'usage-audit-cache.json');
  const actionsFile = path.join(deps.stateDir, 'usage-audit-actions.json');
  const cache = loadCache(cacheFile);
  const actions = loadActions(actionsFile);
  let dirty = false;
  let refreshPromise: Promise<void> | null = null;
  const pendingQueue = new Set<string>();

  function loadActions(fp: string): Record<string, AuditSignatureAction> {
    try {
      const raw = fs.readFileSync(fp, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, AuditSignatureAction>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch { /* missing */ }
    return {};
  }

  function saveActions(): void {
    try {
      fs.mkdirSync(path.dirname(actionsFile), { recursive: true });
      const tmp = `${actionsFile}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(actions, null, 2), 'utf8');
      fs.renameSync(tmp, actionsFile);
    } catch (e) {
      console.warn(`[usageAudit] 保存异常治理状态失败：${(e as Error).message}`);
    }
  }

  function setAction(body: SetAuditActionBody): AuditSignatureAction {
    const prev = actions[body.signature];
    const at = now();
    const next: AuditSignatureAction = {
      signature: body.signature,
      status: body.status,
      updatedAt: at,
      ...(body.status === 'resolved'
        ? { resolvedAt: at }
        : prev?.resolvedAt && body.status !== 'open'
          ? { resolvedAt: prev.resolvedAt }
          : {}),
      ...(body.taskId ? { taskId: body.taskId } : prev?.taskId && body.status === 'dispatched' ? { taskId: prev.taskId } : {}),
      ...(body.note ? { note: body.note } : {}),
    };
    if (body.status === 'open') {
      delete actions[body.signature];
    } else {
      actions[body.signature] = next;
    }
    saveActions();
    return next;
  }

  function fingerprintForTask(taskId: string): { fp: string; exists: boolean; projectId: string } {
    const snap = deps.usage.taskSnapshot(taskId, null, null);
    if (!snap.exists) return { fp: '', exists: false, projectId: '' };
    const seen = new Set<string>();
    const files: string[] = [];
    for (const s of snap.sessions) {
      for (const f of s.files) {
        if (!seen.has(f.path)) { seen.add(f.path); files.push(f.path); }
      }
    }
    const fp = `v${USAGE_DETAIL_DETECTOR_VERSION}|${usageTotal(snap.bucketTotal)}|${snap.bucketTotal.requests}|${taskFileFingerprint(files)}`;
    return { fp, exists: true, projectId: snap.projectId };
  }

  function analyzeAndCacheOne(taskId: string, fp: string): CachedTaskAudit | null {
    const detail = deps.usageDetail.getDetail(taskId, null, null);
    if (!detail) return null;

    const primaryAgent: AgentKind = detail.agents[0] ?? 'agy';
    const trackById = new Map(detail.tracks.map(t => [t.id, t]));
    const anomalies: CachedAnomalyEntry[] = detail.anomalies.map(a => {
      const tr = a.trackId ? trackById.get(a.trackId) : undefined;
      const agent: AgentKind = tr?.agent ?? primaryAgent;
      const bd: UsageImpactBreakdown = a.impactBreakdown ?? {
        uncachedInput: a.impactTokens ?? 0,
        cacheWrite: 0,
        output: 0,
        cacheRead: 0,
        weightedTokens: a.impactTokens ?? 0,
      };
      return {
        code: a.code,
        signature: a.signature ?? `${a.code}:${agent}`,
        severity: a.severity,
        title: a.title,
        summary: a.summary.slice(0, 220),
        suggestion: a.suggestion,
        agent,
        impactBreakdown: bd,
      };
    });

    const oversizedMap = new Map<string, CachedToolEntry>();
    const errorMap = new Map<string, CachedToolEntry>();
    for (const s of detail.steps) {
      for (const inp of s.inputs) {
        if (inp.kind !== 'tool_result') continue;
        const name = inp.toolName || 'tool';
        const key = `${s.agent}|${name}`;
        const amp = inp.amplifiedTokens ?? inp.estimatedTokens;
        if (inp.estimatedTokens >= 8_000 || (inp.estimatedTokens >= 3_000 && amp >= 120_000)) {
          const cur = oversizedMap.get(key) ?? { name, calls: 0, errors: 0, rawTokens: 0, amplifiedTokens: 0, agent: s.agent };
          cur.calls++;
          cur.rawTokens += inp.estimatedTokens;
          cur.amplifiedTokens += amp;
          oversizedMap.set(key, cur);
        }
        if (inp.status === 'error') {
          const cur = errorMap.get(key) ?? { name, calls: 0, errors: 0, rawTokens: 0, amplifiedTokens: 0, agent: s.agent };
          cur.errors++;
          cur.calls++;
          errorMap.set(key, cur);
        }
      }
    }

    const totalBd: UsageImpactBreakdown = {
      uncachedInput: detail.total.input,
      cacheWrite: detail.total.cacheWrite,
      output: detail.total.output,
      cacheRead: detail.total.cacheRead,
      weightedTokens: usageWeightedCost(detail.total),
    };

    const entry: CachedTaskAudit = {
      taskId: detail.taskId,
      fingerprint: fp,
      detectorVersion: USAGE_DETAIL_DETECTOR_VERSION,
      updatedAt: now(),
      endedAt: detail.endedAt ?? detail.startedAt ?? null,
      title: detail.title.slice(0, 100),
      projectId: detail.projectId,
      project: detail.project,
      agents: detail.agents,
      totalTokens: usageTotal(detail.total),
      requests: detail.total.requests,
      peakContextTokens: detail.peakContextTokens,
      availableFiles: detail.transcriptCoverage.availableFiles,
      missingFiles: detail.transcriptCoverage.missingFiles,
      breakdown: totalBd,
      deduplicatedImpact: detail.deduplicatedImpact ?? zeroBreakdown(),
      anomalies,
      oversizedTools: [...oversizedMap.values()],
      errorTools: [...errorMap.values()],
    };
    cache.tasks[taskId] = entry;
    dirty = true;
    return entry;
  }

  function flushCache(): void {
    if (!dirty) return;
    dirty = false;
    saveCacheAtomic(cacheFile, cache);
  }

  function scheduleBackgroundRefresh(taskIds: readonly string[]): void {
    for (const id of taskIds) pendingQueue.add(id);
    if (refreshPromise || pendingQueue.size === 0) return;
    refreshPromise = (async () => {
      try {
        while (pendingQueue.size > 0) {
          const nextId = pendingQueue.values().next().value;
          if (!nextId) break;
          pendingQueue.delete(nextId);
          const { fp, exists } = fingerprintForTask(nextId);
          if (exists) {
            const cur = cache.tasks[nextId];
            if (!cur || cur.fingerprint !== fp || cur.detectorVersion !== USAGE_DETAIL_DETECTOR_VERSION) {
              try { analyzeAndCacheOne(nextId, fp); } catch { /* skip unreadable */ }
            }
          }
          await yieldTick();
        }
      } finally {
        flushCache();
        refreshPromise = null;
      }
    })();
  }

  function selectCandidateTasks(opts: UsageAuditQuery, windowOverride?: { from: number | null; to: number | null }) {
    const from = windowOverride
      ? windowOverride.from
      : opts.days && opts.days > 0 ? now() - opts.days * 86_400_000 : null;
    const to = windowOverride ? windowOverride.to : null;
    const report = deps.usage.report(from, to);
    const candidates: Array<{
      taskId: string;
      title: string;
      project: string;
      agents: AgentKind[];
      totalTokens: number;
      requests: number;
      breakdown: UsageImpactBreakdown;
    }> = [];

    for (const r of report.byTask) {
      if (!r.key) continue; // skip unattributed bucket row
      if (opts.agent && !(r.agents ?? []).includes(opts.agent)) continue;
      if (opts.projectId) {
        const snap = deps.usage.taskSnapshot(r.key, from, null);
        if (snap.projectId !== opts.projectId) continue;
      }
      candidates.push({
        taskId: r.key,
        title: r.label,
        project: r.project ?? '',
        agents: (r.agents ?? []) as AgentKind[],
        totalTokens: usageTotal(r),
        requests: r.requests,
        breakdown: {
          uncachedInput: r.input,
          cacheWrite: r.cacheWrite,
          output: r.output,
          cacheRead: r.cacheRead,
          weightedTokens: usageWeightedCost(r),
        },
      });
    }
    return candidates;
  }

  function buildReport(opts: UsageAuditQuery, candidates: ReturnType<typeof selectCandidateTasks>): { report: UsageAuditReport; staleIds: string[] } {
    const staleIds: string[] = [];
    const cliMap = new Map<AgentKind, UsageAuditCliCoverage>();
    const groupMap = new Map<string, {
      code: TaskUsageAnomalyCode;
      signature: string;
      severity: TaskUsageAnomalySeverity;
      occurrences: number;
      taskIds: Set<string>;
      impactBreakdown: UsageImpactBreakdown;
      sampleTitle: string;
      sampleSummary: string;
      suggestion: string;
      topTasks: Array<{ taskId: string; title: string; project: string; agent: AgentKind; weightedTokens: number }>;
    }>();
    const oversizedMap = new Map<string, UsageAuditToolHotspot>();
    const errorMap = new Map<string, UsageAuditToolHotspot>();
    const totalBd = zeroBreakdown();
    const dedupBd = zeroBreakdown();
    let totalTokens = 0;
    let totalRequests = 0;
    let analyzedTasks = 0;
    let resolvedProjectName = opts.projectName ?? null;

    const topTasksAll: UsageAuditReport['topTasks'] = [];

    for (const c of candidates) {
      if (!resolvedProjectName && opts.projectId && c.project) resolvedProjectName = c.project;
      totalTokens += c.totalTokens;
      totalRequests += c.requests;
      addBreakdown(totalBd, c.breakdown);

      const primaryAgent: AgentKind = c.agents[0] ?? 'agy';
      const cliCov = cliMap.get(primaryAgent) ?? {
        agent: primaryAgent,
        tasks: 0,
        analyzedTasks: 0,
        totalTokens: 0,
        analyzedTokens: 0,
        requests: 0,
        analyzedRequests: 0,
        availableFiles: 0,
        missingFiles: 0,
        coveragePct: 0,
        breakdown: zeroBreakdown(),
      };
      cliCov.tasks++;
      cliCov.totalTokens += c.totalTokens;
      cliCov.requests += c.requests;
      addBreakdown(cliCov.breakdown, c.breakdown);
      cliMap.set(primaryAgent, cliCov);

      const cached = cache.tasks[c.taskId];
      const { fp, exists } = fingerprintForTask(c.taskId);
      const isFresh = Boolean(exists && cached && cached.fingerprint === fp && cached.detectorVersion === USAGE_DETAIL_DETECTOR_VERSION);
      if (!isFresh && exists) staleIds.push(c.taskId);
      if (!cached || cached.detectorVersion !== USAGE_DETAIL_DETECTOR_VERSION) continue;

      analyzedTasks++;
      cliCov.analyzedTasks++;
      cliCov.analyzedTokens += c.totalTokens;
      cliCov.analyzedRequests += c.requests;
      cliCov.availableFiles += cached.availableFiles;
      cliCov.missingFiles += cached.missingFiles;
      addBreakdown(dedupBd, cached.deduplicatedImpact);

      let highCount = 0;
      let warnCount = 0;
      const codes = new Set<TaskUsageAnomalyCode>();

      for (const a of cached.anomalies) {
        if (a.severity === 'high') highCount++;
        else if (a.severity === 'warn') warnCount++;
        codes.add(a.code);

        const gKey = a.signature;
        let g = groupMap.get(gKey);
        if (!g) {
          g = {
            code: a.code,
            signature: a.signature,
            severity: a.severity,
            occurrences: 0,
            taskIds: new Set<string>(),
            impactBreakdown: zeroBreakdown(),
            sampleTitle: a.title,
            sampleSummary: a.summary,
            suggestion: a.suggestion,
            topTasks: [],
          };
          groupMap.set(gKey, g);
        }
        g.occurrences++;
        g.taskIds.add(c.taskId);
        if (SEVERITY_ORDER[a.severity] < SEVERITY_ORDER[g.severity]) {
          g.severity = a.severity;
          g.sampleTitle = a.title;
          g.sampleSummary = a.summary;
        }
        addBreakdown(g.impactBreakdown, a.impactBreakdown);
        g.topTasks.push({
          taskId: c.taskId,
          title: cached.title,
          project: cached.project,
          agent: a.agent,
          weightedTokens: a.impactBreakdown.weightedTokens,
        });
      }

      for (const t of cached.oversizedTools) {
        const cur = oversizedMap.get(t.name) ?? { name: t.name, calls: 0, errors: 0, rawTokens: 0, amplifiedTokens: 0, byCli: {} };
        cur.calls += t.calls;
        cur.rawTokens += t.rawTokens;
        cur.amplifiedTokens += t.amplifiedTokens;
        cur.byCli[t.agent] = (cur.byCli[t.agent] ?? 0) + t.calls;
        oversizedMap.set(t.name, cur);
      }

      for (const t of cached.errorTools) {
        const cur = errorMap.get(t.name) ?? { name: t.name, calls: 0, errors: 0, rawTokens: 0, amplifiedTokens: 0, byCli: {} };
        cur.calls += t.calls;
        cur.errors += t.errors;
        cur.byCli[t.agent] = (cur.byCli[t.agent] ?? 0) + t.errors;
        errorMap.set(t.name, cur);
      }

      if (highCount > 0 || warnCount > 0 || cached.deduplicatedImpact.weightedTokens > 0) {
        topTasksAll.push({
          taskId: c.taskId,
          title: cached.title,
          project: cached.project,
          agents: cached.agents,
          totalTokens: c.totalTokens,
          requests: c.requests,
          peakContextTokens: cached.peakContextTokens,
          highCount,
          warnCount,
          deduplicatedWeightedTokens: cached.deduplicatedImpact.weightedTokens,
          codes: [...codes],
        });
      }
    }

    const cliCoverage = [...cliMap.values()]
      .map(c => ({ ...c, coveragePct: c.totalTokens > 0 ? Math.round((c.analyzedTokens / c.totalTokens) * 1000) / 10 : 100 }))
      .sort((a, b) => b.totalTokens - a.totalTokens);

    const prevRateBySig = new Map<string, number>();
    if (opts.days && opts.days > 0) {
      const span = opts.days * 86_400_000;
      const curFrom = now() - span;
      const prevCandidates = selectCandidateTasks(opts, { from: curFrom - span, to: curFrom });
      let prevReqs = 0;
      const prevOcc = new Map<string, number>();
      for (const pc of prevCandidates) {
        prevReqs += pc.requests;
        const pCached = cache.tasks[pc.taskId];
        if (!pCached || pCached.detectorVersion !== USAGE_DETAIL_DETECTOR_VERSION) continue;
        for (const a of pCached.anomalies) {
          prevOcc.set(a.signature, (prevOcc.get(a.signature) ?? 0) + 1);
        }
      }
      if (prevReqs > 0) {
        for (const [sig, occ] of prevOcc) {
          prevRateBySig.set(sig, Math.round((occ / prevReqs) * 10000) / 100);
        }
      }
    }

    const reqDenom = Math.max(1, totalRequests);
    const anomalyGroups: UsageAuditAnomalyGroup[] = [...groupMap.values()]
      .map(g => {
        const per100 = Math.round((g.occurrences / reqDenom) * 10000) / 100;
        const prevRate = opts.days && opts.days > 0 ? (prevRateBySig.get(g.signature) ?? 0) : null;
        const trendDelta = prevRate !== null ? Math.round((per100 - prevRate) * 100) / 100 : null;
        const action = actions[g.signature];
        let regressedAfterResolve = false;
        if (action?.status === 'resolved' && action.resolvedAt) {
          for (const tid of g.taskIds) {
            const tc = cache.tasks[tid];
            const activityAt = tc?.endedAt ?? tc?.updatedAt ?? 0;
            if (activityAt > action.resolvedAt) { regressedAfterResolve = true; break; }
          }
        }
        return {
          code: g.code,
          signature: g.signature,
          severity: g.severity,
          occurrences: g.occurrences,
          affectedTasks: g.taskIds.size,
          per100Requests: per100,
          ...(prevRate !== null ? { prevPer100Requests: prevRate, trendDeltaPer100: trendDelta } : {}),
          impactBreakdown: g.impactBreakdown,
          sampleTitle: g.sampleTitle,
          sampleSummary: g.sampleSummary,
          suggestion: g.suggestion,
          ...(action ? { action } : {}),
          ...(regressedAfterResolve ? { regressedAfterResolve: true } : {}),
          topTasks: g.topTasks.sort((a, b) => b.weightedTokens - a.weightedTokens).slice(0, 5),
        };
      })
      .sort((a, b) =>
        (SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
        || (b.impactBreakdown.weightedTokens - a.impactBreakdown.weightedTokens),
      );

    topTasksAll.sort((a, b) => b.deduplicatedWeightedTokens - a.deduplicatedWeightedTokens);
    const offset = Math.max(0, opts.offset ?? 0);
    const limit = Math.min(100, Math.max(1, opts.limit ?? 25));

    return {
      staleIds,
      report: {
        detectorVersion: USAGE_DETAIL_DETECTOR_VERSION,
        generatedAt: now(),
        days: opts.days ?? null,
        projectId: opts.projectId ?? null,
        projectName: resolvedProjectName,
        totalTasks: candidates.length,
        analyzedTasks,
        pendingTasks: staleIds.length,
        totalRequests,
        totalTokens,
        totalBreakdown: totalBd,
        deduplicatedAnomalyImpact: dedupBd,
        cliCoverage,
        anomalyGroups: anomalyGroups.slice(0, 40),
        topOversizedTools: [...oversizedMap.values()].sort((a, b) => b.rawTokens - a.rawTokens).slice(0, 15),
        topErrorTools: [...errorMap.values()].sort((a, b) => b.errors - a.errors).slice(0, 15),
        topTasks: topTasksAll.slice(offset, offset + limit),
      },
    };
  }

  function query(opts: UsageAuditQuery = {}): UsageAuditReport {
    const candidates = selectCandidateTasks(opts);
    const { report, staleIds } = buildReport(opts, candidates);
    if (staleIds.length > 0) scheduleBackgroundRefresh(staleIds);
    return report;
  }

  async function queryAsync(opts: UsageAuditQuery = {}): Promise<UsageAuditReport> {
    const candidates = selectCandidateTasks(opts);
    const cap = Math.max(1, opts.maxRefresh ?? 200);
    let refreshed = 0;
    for (const c of candidates) {
      if (refreshed >= cap) break;
      const { fp, exists } = fingerprintForTask(c.taskId);
      if (!exists) continue;
      const cur = cache.tasks[c.taskId];
      if (!cur || cur.fingerprint !== fp || cur.detectorVersion !== USAGE_DETAIL_DETECTOR_VERSION) {
        try { analyzeAndCacheOne(c.taskId, fp); } catch { /* skip */ }
        refreshed++;
        await yieldTick();
      }
    }
    flushCache();
    return buildReport(opts, candidates).report;
  }

  return { query, queryAsync, setAction, flushCache };
}

export type UsageAudit = ReturnType<typeof createUsageAudit>;
