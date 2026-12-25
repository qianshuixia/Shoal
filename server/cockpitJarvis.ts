import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type {
  ButlerLiveState,
  CockpitCardItem,
  CockpitCardView,
  CockpitPlaybookView,
  CockpitProjectGroupLink,
  JarvisAlertSeverity,
  JarvisDecisionItem,
  JarvisLaunchpadSite,
  JarvisPluginBadge,
  JarvisProbeStatus,
  JarvisPulseSource,
  JarvisReviewLaunch,
  JarvisSnapshot,
  JarvisStudyItem,
  Project,
  SessionInfo,
  Task,
} from '../shared/protocol.ts';
import { isJarvisActionable } from '../shared/protocol.ts';
import type { LoadedCockpitConfig } from './cockpitConfig.ts';
import { classifyWithSource, findJarvisSource, type JarvisItemVerdict } from './cockpitJarvisConfig.ts';
import { formatDatePartsInTz, nextDayStr } from './cockpitButler.ts';
import { atomicWriteJsonFile, killProcessTree } from './cockpitLock.ts';
import type { CockpitRunRecord } from './cockpitRuns.ts';

const PROBE_TIMEOUT_MS = 25_000;
const PROBE_CONCURRENCY = 4;
const PROBE_DISCOVERY_TTL_MS = 30_000;
const MAX_DECISIONS = 24;
const PASSIVE_RULE_RE = /0\s*分钟|免打卡|休整|静置保活|无需人工/;

// ---- 1. Snooze Store (<stateDir>/cockpit/snoozes.json) ----

const sevRank = (s: JarvisAlertSeverity): number => (s === 'urgent' ? 3 : s === 'warn' ? 2 : 1);

interface SnoozeEntry {
  until: number;
  updatedAt: number;
  severity?: JarvisAlertSeverity; // what the user put off; a more severe row under the same id comes back
}

interface SnoozeDisk {
  version: 1;
  items: Record<string, SnoozeEntry>;
}

export class JarvisSnoozeStore {
  private readonly filePath: string;
  private items: Record<string, SnoozeEntry> = {};

  constructor(stateDir: string) {
    this.filePath = path.join(stateDir, 'cockpit', 'snoozes.json');
    this.load();
  }

  private load(): void {
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<SnoozeDisk>;
      if (raw?.version === 1 && raw.items && typeof raw.items === 'object') {
        const clean: Record<string, SnoozeEntry> = {};
        for (const [k, v] of Object.entries(raw.items)) {
          if (k && v && typeof v.until === 'number' && Number.isFinite(v.until)) {
            clean[k] = {
              until: v.until,
              updatedAt: typeof v.updatedAt === 'number' ? v.updatedAt : v.until,
              ...(v.severity === 'urgent' || v.severity === 'warn' || v.severity === 'info' ? { severity: v.severity } : {}),
            };
          }
        }
        this.items = clean;
      }
    } catch {
      this.items = {};
    }
  }

  private save(strict = false): void {
    try {
      atomicWriteJsonFile(this.filePath, { version: 1, items: this.items } satisfies SnoozeDisk);
    } catch (err) {
      if (strict) {
        throw new Error(`延后状态持久化失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  prune(nowMs: number): void {
    let changed = false;
    for (const [k, v] of Object.entries(this.items)) {
      if (v.until <= nowMs) {
        delete this.items[k];
        changed = true;
      }
    }
    if (changed) this.save(false);
  }

  isSnoozed(id: string, nowMs: number, severity: JarvisAlertSeverity): boolean {
    const entry = this.items[id];
    if (!entry) return false;
    if (entry.until <= nowMs) {
      delete this.items[id];
      this.save(false);
      return false;
    }
    return !entry.severity || sevRank(severity) <= sevRank(entry.severity);
  }

  private computeTomorrowMorningMs(nowMs: number, timezone: string): number {
    const { date } = formatDatePartsInTz(nowMs, timezone);
    const tomorrow = nextDayStr(date);
    const targetWallUtc = Date.parse(`${tomorrow}T08:30:00Z`);
    if (Number.isFinite(targetWallUtc)) {
      try {
        const fmt = new Intl.DateTimeFormat('en-CA', {
          timeZone: timezone,
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        });
        const wallOffsetAt = (utcMs: number): number | null => {
          const p = Object.fromEntries(fmt.formatToParts(new Date(utcMs)).map(x => [x.type, x.value]));
          const wallMs = Date.parse(
            `${p.year}-${p.month}-${p.day}T${String(Number(p.hour) % 24).padStart(2, '0')}:${p.minute}:00Z`,
          );
          return Number.isFinite(wallMs) ? wallMs - utcMs : null;
        };
        // Two-step fixed-point iteration resolves DST transitions accurately (e.g. spring-forward days)
        const off1 = wallOffsetAt(targetWallUtc);
        if (off1 !== null) {
          const cand1 = targetWallUtc - off1;
          const off2 = wallOffsetAt(cand1);
          const finalMs = off2 !== null ? targetWallUtc - off2 : cand1;
          if (finalMs > nowMs + 2 * 3600_000) return finalMs;
        }
      } catch {
        // fallback below
      }
    }
    return nowMs + 16 * 3600_000;
  }

  snooze(id: string, mode: '4h' | 'tomorrow', nowMs: number, timezone: string, severity?: JarvisAlertSeverity): number {
    const key = id.trim().slice(0, 180);
    if (!key) return nowMs;
    const until = mode === '4h' ? nowMs + 4 * 3600_000 : this.computeTomorrowMorningMs(nowMs, timezone);
    const prev = { ...this.items };
    this.items[key] = { until, updatedAt: nowMs, ...(severity ? { severity } : {}) };
    try {
      this.save(true);
    } catch (err) {
      this.items = prev;
      throw err;
    }
    return until;
  }

  unsnooze(id?: string): void {
    const prev = { ...this.items };
    if (!id) {
      this.items = {};
    } else if (Object.hasOwn(this.items, id)) {
      delete this.items[id];
    } else {
      return;
    }
    try {
      this.save(true);
    } catch (err) {
      this.items = prev;
      throw err;
    }
  }

  activeCount(nowMs: number): number {
    this.prune(nowMs);
    return Object.keys(this.items).length;
  }
}

// ---- 2. L0 Zero-Token Daily-Checklist Probe Discovery & Runner ----

interface DiscoveredSite {
  projectId: string;
  projectName: string;
  projectPath: string;
  skillPath: string;
  probeScriptPath?: string;
}

interface ParsedProbeFile {
  status: JarvisProbeStatus;
  summary: string;
  todayRule?: string;
  updatedAt: number;
  alerts: string[];
  warnings: string[];
  dueCheckpoint?: string;
  domain?: string;
  tier?: string;
}

interface ProbeExecResult {
  date: string;
  exitCode: number | null;
  ranAt: number;
  error?: string;
}

function safeReadJson(filePath: string): Record<string, unknown> | null {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > 512 * 1024) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function cut(s: unknown, maxLen: number): string {
  if (typeof s !== 'string') return '';
  return [...s.trim()].slice(0, maxLen).join('');
}

function extractDomainFromOrigin(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    return new URL(raw.trim()).hostname.replace(/^www\./, '');
  } catch {
    return raw.trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  }
}

function readSiteProbeResult(projectPath: string, todayDate: string, execRes?: ProbeExecResult): ParsedProbeFile | null {
  const probeDir = path.join(projectPath, '.tmp', 'daily-checklist');
  const candidates = [
    path.join(probeDir, `${todayDate}.json`),
    path.join(probeDir, `${todayDate}-public.json`),
  ];

  let pickedFile: string | null = null;
  let pickedMtime = 0;
  for (const c of candidates) {
    try {
      const st = fs.statSync(c);
      if (st.isFile() && st.mtimeMs >= pickedMtime) {
        pickedFile = c;
        pickedMtime = st.mtimeMs;
      }
    } catch {
      // missing
    }
  }

  // Fallback: read optional growth-state.json for tier/domain metadata
  const growthState = safeReadJson(path.join(projectPath, 'docs', 'growth', 'growth-state.json'));
  const stateDomain = cut(growthState?.domain ?? growthState?.site, 80) || undefined;
  const stateTier = cut(growthState?.tier, 32) || undefined;

  // Only trust execRes from TODAY; if a fresher probe JSON was written AFTER execRes (e.g. by external run), trust the file!
  const activeExecRes =
    execRes && execRes.date === todayDate && (!pickedFile || execRes.ranAt >= pickedMtime)
      ? execRes
      : undefined;

  if (!pickedFile) {
    if (activeExecRes && activeExecRes.exitCode !== null && activeExecRes.exitCode !== 0) {
      return {
        status: activeExecRes.exitCode === 2 ? 'alert' : 'error',
        summary: activeExecRes.error || `探针返回异常码 ${activeExecRes.exitCode}`,
        updatedAt: activeExecRes.ranAt,
        alerts: [activeExecRes.error || `探针返回异常码 ${activeExecRes.exitCode}`],
        warnings: [],
        ...(stateDomain ? { domain: stateDomain } : {}),
        ...(stateTier ? { tier: stateTier } : {}),
      };
    }
    return null;
  }

  const data = safeReadJson(pickedFile);
  if (!data) return null;

  const rawOverall = typeof data.overall_status === 'string' ? data.overall_status.toUpperCase() : '';
  const alerts = Array.isArray(data.alerts)
    ? data.alerts.map(a => cut(typeof a === 'string' ? a : (a as Record<string, unknown>)?.message ?? JSON.stringify(a), 140)).filter(Boolean)
    : [];
  const warnings = Array.isArray(data.warnings)
    ? data.warnings.map(w => cut(typeof w === 'string' ? w : (w as Record<string, unknown>)?.message ?? JSON.stringify(w), 140)).filter(Boolean)
    : [];

  let dueCheckpoint: string | undefined;
  if (Array.isArray(data.upcoming_checkpoints)) {
    for (const cp of data.upcoming_checkpoints) {
      if (!cp || typeof cp !== 'object') continue;
      const o = cp as Record<string, unknown>;
      const daysLeft = typeof o.days_left === 'number' ? o.days_left : null;
      const cpDate = typeof o.date === 'string' ? o.date : '';
      if ((daysLeft !== null && daysLeft <= 0) || (cpDate && cpDate <= todayDate)) {
        dueCheckpoint = cut(o.label, 120) || cpDate;
        break;
      }
    }
  }

  let status: JarvisProbeStatus = 'green';
  if (activeExecRes?.exitCode === 1) {
    status = 'error';
  } else if (rawOverall === 'ALERT' || alerts.length > 0 || activeExecRes?.exitCode === 2) {
    status = 'alert';
  } else if (rawOverall === 'WARN' || warnings.length > 0 || Boolean(dueCheckpoint)) {
    status = 'warn';
  }

  const todayRule = cut(data.today_schedule_rule, 140) || undefined;
  const generatedMs = typeof data.generated_at === 'string' ? Date.parse(data.generated_at) : NaN;
  const updatedAt = Number.isFinite(generatedMs) ? generatedMs : pickedMtime;
  const domain = extractDomainFromOrigin(data.origin) ?? stateDomain;

  let summary: string;
  if (status === 'alert') {
    summary = alerts[0] || '探针检测到生产告警';
  } else if (status === 'error') {
    summary = activeExecRes?.error || '探针脚本执行异常';
  } else if (dueCheckpoint) {
    summary = `今日检查点到期：${dueCheckpoint}`;
  } else if (status === 'warn') {
    summary = warnings[0] || todayRule || '探针有待关注提醒';
  } else {
    summary = todayRule || '生产探针全绿';
  }

  return {
    status,
    summary,
    ...(todayRule ? { todayRule } : {}),
    updatedAt,
    alerts,
    warnings,
    ...(dueCheckpoint ? { dueCheckpoint } : {}),
    ...(domain ? { domain } : {}),
    ...(stateTier ? { tier: stateTier } : {}),
  };
}

export class JarvisSiteProbeManager {
  private discovered: DiscoveredSite[] = [];
  private discoveredAt = 0;
  private execResults = new Map<string, ProbeExecResult>();
  private running = false;
  private lastRunAt: number | undefined;
  private readonly onChange: () => void;
  private readonly now: () => number;

  constructor(opts: { onChange: () => void; now?: () => number }) {
    this.onChange = opts.onChange;
    this.now = opts.now ?? (() => Date.now());
  }

  isRunning(): boolean {
    return this.running;
  }

  getLastRunAt(): number | undefined {
    return this.lastRunAt;
  }

  discoverSites(
    projects: readonly Project[],
    force = false,
    trustedProjectIds?: ReadonlySet<string>,
  ): DiscoveredSite[] {
    const cur = this.now();
    if (!force && cur - this.discoveredAt < PROBE_DISCOVERY_TTL_MS && this.discovered.length > 0) {
      const idSet = new Set(projects.map(p => p.id));
      if (this.discovered.every(d => idSet.has(d.projectId))) {
        return this.discovered;
      }
    }
    const found: DiscoveredSite[] = [];
    for (const p of projects) {
      if (!p.path) continue;
      const skillPath = path.join(p.path, '.agent', 'skills', 'daily-checklist', 'SKILL.md');
      try {
        if (!fs.existsSync(skillPath)) continue;
        // Security guardrail (fail-closed): only allow probe scripts in projects explicitly registered in projects.yaml OR carrying own growth-state.json
        const isTrusted =
          Boolean(trustedProjectIds?.has(p.id)) ||
          fs.existsSync(path.join(p.path, 'docs', 'growth', 'growth-state.json'));
        const scriptPath = path.join(p.path, '.agent', 'skills', 'daily-checklist', 'scripts', 'run-daily-probes.mjs');
        found.push({
          projectId: p.id,
          projectName: p.name,
          projectPath: p.path,
          skillPath,
          ...(isTrusted && fs.existsSync(scriptPath) ? { probeScriptPath: scriptPath } : {}),
        });
      } catch {
        // inaccessible path; skip safely
      }
    }
    this.discovered = found;
    this.discoveredAt = cur;
    return found;
  }

  getSiteProbeState(site: DiscoveredSite, todayDate: string): ParsedProbeFile | null {
    return readSiteProbeResult(site.projectPath, todayDate, this.execResults.get(site.projectId));
  }

  async runAllProbes(
    projects: readonly Project[],
    todayDate: string,
    trustedProjectIds?: ReadonlySet<string>,
  ): Promise<{ ran: number; failed: number }> {
    if (this.running) return { ran: 0, failed: 0 };
    const sites = this.discoverSites(projects, true, trustedProjectIds).filter(s => Boolean(s.probeScriptPath));
    if (sites.length === 0) return { ran: 0, failed: 0 };

    this.running = true;
    this.onChange();

    let ran = 0;
    let failed = 0;
    try {
      const queue = [...sites];
      const worker = async () => {
        while (queue.length > 0) {
          const site = queue.shift();
          if (!site?.probeScriptPath) break;
          const res = await this.runSingleProbe(site, todayDate);
          this.execResults.set(site.projectId, res);
          ran += 1;
          if (res.exitCode !== 0 && res.exitCode !== 2) failed += 1;
        }
      };
      const workers = Array.from({ length: Math.min(PROBE_CONCURRENCY, sites.length) }, () => worker());
      await Promise.all(workers);
      this.lastRunAt = this.now();
    } finally {
      this.running = false;
      this.onChange();
    }
    return { ran, failed };
  }

  private runSingleProbe(site: DiscoveredSite, todayDate: string): Promise<ProbeExecResult> {
    return new Promise(resolve => {
      let settled = false;
      let stderrBuf = '';
      const child = spawn(process.execPath, [site.probeScriptPath!], {
        cwd: site.projectPath,
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe'],
        env: { ...process.env, NO_COLOR: '1' },
      });
      const finish = (res: ProbeExecResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(res);
      };
      const timer = setTimeout(() => {
        if (child.pid) void killProcessTree(child.pid, false, true);
        finish({ date: todayDate, exitCode: 1, ranAt: this.now(), error: '探针超时（>25s）' });
      }, PROBE_TIMEOUT_MS);
      timer.unref?.();

      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderrBuf.length < 2048) stderrBuf += chunk.toString('utf8');
      });
      child.on('error', err => {
        finish({ date: todayDate, exitCode: 1, ranAt: this.now(), error: cut(err.message, 140) || '探针启动失败' });
      });
      child.on('close', code => {
        finish({
          date: todayDate,
          exitCode: code,
          ranAt: this.now(),
          ...(code !== 0 && code !== 2 && stderrBuf.trim() ? { error: cut(stderrBuf, 140) } : {}),
        });
      });
    });
  }
}

// ---- 3. Serene Sanctuary Study Reader (files listed under jarvis.study) ----

// Plain string comparison: this runs on every snapshot, so it must not touch the disk per project.
function pathKey(raw: string): string {
  const abs = path.resolve(raw);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

function findConfiguredProject(projects: readonly Project[], ref: string | undefined): Project | undefined {
  if (!ref) return undefined;
  const key = pathKey(ref);
  return projects.find(p => p.name === ref || pathKey(p.path) === key);
}

function fmtShortIsoDay(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const m = raw.match(/(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[2]}-${m[3]}` : '';
}

const objectOf = (v: unknown): Record<string, Record<string, unknown>> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, Record<string, unknown>>) : null;

export function readStudyItems(config: LoadedCockpitConfig, projects: readonly Project[]): JarvisStudyItem[] {
  const out: JarvisStudyItem[] = [];
  for (const st of config.jarvis.study) {
    const data = safeReadJson(st.file);
    let title = st.fallbackTitle;
    let subtitle = st.fallbackSubtitle ?? '随时接续上次进度';
    let ts = NaN;
    if (st.format === 'items') {
      // { items: { <id>: { status, progress_pct, updated_at } } }
      const entries = Object.entries(objectOf(data?.items) ?? {})
        .filter(([, v]) => v && typeof v === 'object')
        .sort((a, b) => Date.parse(String(b[1].updated_at ?? '')) - Date.parse(String(a[1].updated_at ?? '')));
      const active = entries.find(([, v]) => v.status === 'learning') ?? entries[0];
      if (active) {
        const [itemId, val] = active;
        const pct = typeof val.progress_pct === 'number' ? `${Math.round(val.progress_pct)}%` : '';
        const day = fmtShortIsoDay(val.updated_at);
        title = st.titles[itemId] ?? itemId.replaceAll('_', ' ');
        const parts = [pct ? `已读 ${pct}` : '', day ? `上次 ${day}` : ''].filter(Boolean);
        subtitle = parts.length > 0 ? parts.join(' · ') : '继续上次停驻篇章';
        ts = Date.parse(String(val.updated_at ?? ''));
      }
    } else {
      // { courses: { <id>: { done: {...}, last: { stage_id, at } } } }
      const first = Object.entries(objectOf(data?.courses) ?? {}).find(([, v]) => v && typeof v === 'object');
      if (first) {
        const [courseId, val] = first;
        const last = (val.last && typeof val.last === 'object' ? val.last : {}) as Record<string, unknown>;
        const stageId = typeof last.stage_id === 'string' && last.stage_id ? last.stage_id.toUpperCase() : 'S0';
        const day = fmtShortIsoDay(last.at);
        title = st.titles[courseId] ?? courseId;
        subtitle = [`阶段 ${stageId}`, `已完成 ${Object.keys(objectOf(val.done) ?? {}).length} 节`, day ? `上次 ${day}` : ''].filter(Boolean).join(' · ');
        ts = Date.parse(String(last.at ?? ''));
      }
    }
    if (!title) continue;
    const project = findConfiguredProject(projects, st.project);
    out.push({
      id: st.id,
      label: st.label,
      title,
      subtitle,
      ...(st.pluginId ? { pluginId: st.pluginId } : {}),
      ...(st.pluginRoute ? { pluginRoute: st.pluginRoute } : {}),
      ...(st.actionLabel ? { actionLabel: st.actionLabel } : {}),
      ...(st.prompt ? { prompt: st.prompt.replaceAll('{{title}}', title).replaceAll('{{subtitle}}', subtitle) } : {}),
      ...(project ? { projectId: project.id } : {}),
      ...(Number.isFinite(ts) ? { updatedAt: ts } : {}),
    });
  }
  return out;
}

// ---- 4. Converged Jarvis Snapshot Builder ----

function hashKey(s: string): string {
  return crypto.createHash('sha256').update(s).digest('hex').slice(0, 10);
}

function classifyCardItemForJarvis(config: LoadedCockpitConfig, card: CockpitCardView, item: CockpitCardItem): JarvisItemVerdict {
  const src = findJarvisSource(config.jarvis, card);
  if (src) return classifyWithSource(src, card, item);

  // Generic connectors: surface ONLY degraded / warn / urgent items
  const include = Boolean(card.degraded) || item.tone === 'danger' || item.tone === 'warn' || card.severity === 'urgent';
  return {
    include,
    source: 'cockpit',
    category: item.category ?? 'exception',
    severity: item.tone === 'danger' || card.severity === 'urgent' ? 'urgent' : 'warn',
    ...(item.pluginId ? { pluginId: item.pluginId } : {}),
    ...(item.pluginRoute ? { pluginRoute: item.pluginRoute } : {}),
    ...(item.playbookId ? { playbookId: item.playbookId } : card.suggestedPlaybook ? { playbookId: card.suggestedPlaybook.playbookId } : {}),
    ...(item.launchLabel ? { launchLabel: item.launchLabel } : {}),
  };
}

export function buildJarvisSnapshot(args: {
  now: number;
  timezone: string;
  config: LoadedCockpitConfig;
  projects: readonly Project[];
  tasks: readonly Task[];
  sessions: readonly SessionInfo[];
  projectLinks: Record<string, CockpitProjectGroupLink>;
  cards: readonly CockpitCardView[];
  connectorCards: CockpitCardView[]; // as cached, before cross-source dedupe
  playbooks: readonly CockpitPlaybookView[];
  allRuns: readonly CockpitRunRecord[];
  pendingApprovalCount: number;
  missedScheduleCount: number;
  stalledRunCount: number;
  orphanTaintedLockCount: number;
  needsYouTaskCount: number;
  probeManager: JarvisSiteProbeManager;
  snoozeStore: JarvisSnoozeStore;
}): JarvisSnapshot {
  const { date: todayDate } = formatDatePartsInTz(args.now, args.timezone);
  const projectById = new Map(args.projects.map(p => [p.id, p]));
  const taskById = new Map(args.tasks.map(t => [t.id, t]));
  const sessById = new Map(args.sessions.map(s => [s.id, s]));
  const pbIds = new Set(args.playbooks.map(p => p.id));

  const { daily, review, siteProbe } = args.config.jarvis;
  const reviewProject = findConfiguredProject(args.projects, review?.project);

  // Index today's daily-checklist runs & active tasks per projectId
  const siteLiveMap = new Map<string, { state: ButlerLiveState; taskId?: string; sessionId?: string }>();
  const rankLive = (s: ButlerLiveState): number =>
    s === 'needs_you' ? 5 : s === 'running' ? 4 : s === 'review' ? 3 : s === 'done' ? 2 : s === 'failed' ? 1 : 0;

  for (const r of args.allRuns) {
    if (!r.projectId) continue;
    if (r.playbookId !== daily.playbookId && r.playbookId !== 'jarvis-daily-checklist') continue;
    const rDate = formatDatePartsInTz(r.startedAt ?? r.createdAt, args.timezone).date;
    const isRelevant = rDate === todayDate || r.status === 'running';
    if (!isRelevant) continue;

    let state: ButlerLiveState = 'idle';
    let taskId = r.linkedTaskId;
    let sessionId = r.linkedSessionId;
    if (r.linkedTaskId) {
      const t = taskById.get(r.linkedTaskId);
      const s = t?.sessionId ? sessById.get(t.sessionId) : sessionId ? sessById.get(sessionId) : undefined;
      if (t?.phase === 'approved' || t?.phase === 'archived') {
        state = 'done';
        sessionId = t.sessionId ?? sessionId;
      } else if (s && s.status !== 'exited') {
        state = s.status === 'needs_you' ? 'needs_you' : 'running';
        sessionId = s.id;
      } else if (t?.phase === 'review') {
        state = 'review';
        sessionId = t.sessionId ?? sessionId;
      }
    } else if (r.status === 'running') {
      state = 'running';
    } else if (r.status === 'succeeded') {
      state = 'done';
    } else if (r.status === 'failed' || r.status === 'timed_out' || r.status === 'stalled') {
      state = 'failed';
    }
    const prev = siteLiveMap.get(r.projectId);
    if (!prev || rankLive(state) > rankLive(prev.state)) {
      siteLiveMap.set(r.projectId, { state, taskId, sessionId });
    }
  }

  // 1. Discover & build L2 Launchpad sites (only auto-run probes for registry-trusted projects)
  const trustedProjectIds = new Set(
    Object.values(args.projectLinks)
      .filter(l => Boolean(l.registryId))
      .map(l => l.projectId),
  );
  const discoveredSites = args.probeManager.discoverSites(args.projects, false, trustedProjectIds);
  const launchpad: JarvisLaunchpadSite[] = [];
  const rawDecisions: JarvisDecisionItem[] = [];
  const decisionIndexById = new Map<string, number>();

  // Same id twice: keep the more severe row, so a routine entry can never hide a real alert
  const pushDecision = (d: JarvisDecisionItem) => {
    const at = decisionIndexById.get(d.id);
    if (at === undefined) {
      decisionIndexById.set(d.id, rawDecisions.length);
      rawDecisions.push(d);
    } else if (sevRank(d.severity) > sevRank(rawDecisions[at].severity)) {
      rawDecisions[at] = d;
    }
  };

  for (const site of discoveredSites) {
    const probe = args.probeManager.getSiteProbeState(site, todayDate);
    const link = args.projectLinks[site.projectId];
    const live = siteLiveMap.get(site.projectId);
    const liveState: ButlerLiveState = live?.state ?? 'idle';
    const probeStatus: JarvisProbeStatus = probe?.status ?? 'pending';
    const isPassiveGreen = probeStatus === 'green' && (!probe?.todayRule || PASSIVE_RULE_RE.test(probe.todayRule));

    let needsAttention = false;
    let attentionReason: string | undefined;
    if (liveState === 'needs_you') {
      needsAttention = true;
      attentionReason = '会话等你回复';
    } else if (liveState === 'running') {
      needsAttention = true;
      attentionReason = `${daily.label}执行中`;
    } else if (liveState === 'review') {
      needsAttention = true;
      attentionReason = '交付待验收';
    } else if (probeStatus === 'alert') {
      needsAttention = true;
      attentionReason = '探针告警';
    } else if (probeStatus === 'error') {
      needsAttention = true;
      attentionReason = '探针运行异常';
    } else if (probe?.dueCheckpoint) {
      needsAttention = true;
      attentionReason = '今日检查点到期';
    } else if (probeStatus === 'warn') {
      needsAttention = true;
      attentionReason = '探针提醒';
    } else if (probeStatus === 'pending' && liveState !== 'done') {
      needsAttention = true;
      attentionReason = '今日待预探';
    } else if (probeStatus === 'green' && !isPassiveGreen && liveState !== 'done') {
      // Has an active non-zero-minute daily rule today
      needsAttention = true;
      attentionReason = '今日待推进';
    }

    launchpad.push({
      projectId: site.projectId,
      projectName: site.projectName,
      ...(probe?.domain || link?.domain ? { domain: probe?.domain || link?.domain } : {}),
      ...(probe?.tier || link?.stage ? { tier: probe?.tier || link?.stage } : {}),
      probeStatus,
      ...(probe?.summary ? { probeSummary: probe.summary } : {}),
      ...(probe?.todayRule ? { todayRule: probe.todayRule } : {}),
      ...(probe?.updatedAt ? { probeUpdatedAt: probe.updatedAt } : {}),
      needsAttention,
      ...(attentionReason ? { attentionReason } : {}),
      ...(probe?.dueCheckpoint ? { checkpointDue: true } : {}),
      hasProbeScript: Boolean(site.probeScriptPath),
      liveState,
      ...(live?.taskId ? { linkedTaskId: live.taskId } : {}),
      ...(live?.sessionId ? { linkedSessionId: live.sessionId } : {}),
      ...(pbIds.has(daily.playbookId) ? { playbookId: daily.playbookId } : {}),
    });

    // Promote true ALERT / ERROR site probes into L1 Decision Inbox
    if (probeStatus === 'alert' || probeStatus === 'error') {
      pushDecision({
        id: `site-probe:${site.projectId}:${probeStatus}`,
        source: 'site-probe',
        category: 'site_probe',
        severity: probeStatus === 'alert' ? 'urgent' : 'warn',
        title: `${site.projectName}：${probe?.summary || '每日探针检测到异常'}`,
        ...(probe?.alerts.length && probe.alerts.length > 1
          ? { detail: probe.alerts.slice(0, 4).join('\n') }
          : {}),
        badge: probeStatus === 'alert' ? '探针告警' : '探针异常',
        projectId: site.projectId,
        projectName: site.projectName,
        ...(pbIds.has(daily.playbookId) ? { playbookId: daily.playbookId } : {}),
        launchLabel: '一键修复',
        ...siteProbe,
        liveState,
        ...(live?.taskId ? { linkedTaskId: live.taskId } : {}),
        ...(live?.sessionId ? { linkedSessionId: live.sessionId } : {}),
        updatedAt: probe?.updatedAt ?? args.now,
      });
    }
  }

  // Sort launchpad: alert/needs_you > running/review > warn/attention > pending > green > done
  const launchpadRank = (s: JarvisLaunchpadSite): number => {
    if (s.liveState === 'needs_you') return 90;
    if (s.probeStatus === 'alert') return 85;
    if (s.liveState === 'running') return 80;
    if (s.liveState === 'review') return 75;
    if (s.probeStatus === 'error') return 70;
    if (s.probeStatus === 'warn') return 60;
    if (s.needsAttention && s.liveState !== 'done') return 50;
    if (s.liveState === 'done') return 10;
    return 20;
  };
  launchpad.sort((a, b) => launchpadRank(b) - launchpadRank(a) || a.projectName.localeCompare(b.projectName));

  // 2. Converge L1 Decisions from active connectors & cards (strictly exception/decision-first)
  const connectorIds = new Set(args.config.connectors.map(c => c.id));
  // A degraded card has its own id, so a source silenced through `cardIds` is recognised by the cards it still caches.
  // Judged before cross-source dedupe, which may have dropped its normal card. All of them must be quiet: a connector that also feeds a normal card still has to report its failure.
  const quietByConnector = new Map<string, boolean>();
  for (const c of args.connectorCards) {
    if (c.degraded) continue;
    const quiet = Boolean(findJarvisSource(args.config.jarvis, c)?.quiet);
    quietByConnector.set(c.sourceId, quiet && (quietByConnector.get(c.sourceId) ?? true));
  }

  for (const card of args.cards) {
    // Quiet sources never enter L1 decisions or the top-bar badge, not even when degraded
    const src = findJarvisSource(args.config.jarvis, card);
    if (src?.quiet || (card.degraded && !src && quietByConnector.get(card.sourceId))) continue;

    if (card.degraded) {
      pushDecision({
        id: `cockpit:${card.sourceId}:degraded`,
        source: 'cockpit',
        category: 'exception',
        severity: 'warn',
        title: `${card.sourceName || card.title} · 连接器异常`,
        detail: card.summary,
        badge: '采集异常',
        ...(connectorIds.has(card.sourceId) ? { connectorId: card.sourceId } : {}),
        updatedAt: card.updatedAt ?? args.now,
      });
      continue;
    }

    const items = card.items ?? [];
    if (items.length === 0) {
      // Card without items only enters L1 if severity is urgent
      if (card.severity === 'urgent') {
        const srcId = src?.id ?? 'cockpit';
        pushDecision({
          id: `${srcId}:${card.id}:urgent`,
          source: srcId,
          category: src?.category ?? 'exception',
          severity: 'urgent',
          title: card.title,
          detail: card.summary,
          badge: '紧急告警',
          ...(card.suggestedPlaybook && pbIds.has(card.suggestedPlaybook.playbookId)
            ? {
                playbookId: card.suggestedPlaybook.playbookId,
                playbookParams: card.suggestedPlaybook.params,
                launchLabel: card.suggestedPlaybook.label,
              }
            : {}),
          ...(src?.pluginId ? { pluginId: src.pluginId } : {}),
          ...(src?.pluginRoute ? { pluginRoute: src.pluginRoute } : {}),
          ...(src?.pluginLabel ? { pluginLabel: src.pluginLabel } : {}),
          updatedAt: card.updatedAt ?? args.now,
        });
      }
      continue;
    }

    for (const item of items) {
      const cls = classifyCardItemForJarvis(args.config, card, item);
      if (!cls.include) continue;

      const proj = item.projectId ? projectById.get(item.projectId) : undefined;
      const effectiveProjectId =
        proj?.id ??
        (cls.useReviewProject ? reviewProject?.id : undefined);
      const effectiveProject = effectiveProjectId ? projectById.get(effectiveProjectId) : undefined;
      const validPbId = cls.playbookId && pbIds.has(cls.playbookId) ? cls.playbookId : undefined;

      const stableToken = item.dedupeKey ? item.dedupeKey : hashKey(item.title);
      const canonicalId = `${cls.source}:${effectiveProjectId || card.id}:${cls.category}:${stableToken}`;
      pushDecision({
        id: canonicalId,
        source: cls.source,
        category: cls.category,
        severity: cls.severity,
        title: item.title,
        ...(item.subtitle ? { detail: item.subtitle } : {}),
        ...(item.badge ? { badge: item.badge } : {}),
        ...(item.nonIdempotent ? { nonIdempotent: true } : {}),
        ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
        ...(effectiveProject ? { projectName: effectiveProject.name } : {}),
        ...(validPbId ? { playbookId: validPbId } : {}),
        ...(item.playbookParams
          ? { playbookParams: item.playbookParams }
          : effectiveProjectId && validPbId
            ? { playbookParams: { projectId: effectiveProjectId } }
            : {}),
        ...(cls.launchLabel ? { launchLabel: cls.launchLabel } : {}),
        ...(cls.pluginId ? { pluginId: cls.pluginId } : {}),
        ...(cls.pluginRoute ? { pluginRoute: cls.pluginRoute } : {}),
        ...(cls.pluginLabel ? { pluginLabel: cls.pluginLabel } : {}),
        ...(item.liveStatus ? { liveState: item.liveStatus } : {}),
        ...(item.sessionId ? { linkedSessionId: item.sessionId } : {}),
        updatedAt: card.updatedAt ?? args.now,
      });
    }
  }

  // Filter out snoozed items (P0 approvals are separate and never snoozed here)
  args.snoozeStore.prune(args.now);
  let snoozedCount = 0;
  const activeDecisions: JarvisDecisionItem[] = [];
  for (const d of rawDecisions) {
    if (args.snoozeStore.isSnoozed(d.id, args.now, d.severity)) {
      snoozedCount += 1;
      continue;
    }
    activeDecisions.push(d);
  }

  activeDecisions.sort((a, b) => sevRank(b.severity) - sevRank(a.severity) || b.updatedAt - a.updatedAt);
  const trimmedDecisions = activeDecisions.slice(0, MAX_DECISIONS);
  // Counted from the actionable rows actually listed, so duplicates, snoozed and routine reviews do not light the strip
  const dueReviewCount = trimmedDecisions.filter(d => d.category === 'review_due' && isJarvisActionable(d)).length;
  const readyExpCount = trimmedDecisions.filter(d => d.category === 'experiment_ready' && isJarvisActionable(d)).length;

  // 3. Review strip: shown when a review project is configured and registered, or something is due
  const reviewLaunch: JarvisReviewLaunch | undefined =
    reviewProject || dueReviewCount > 0 || readyExpCount > 0
      ? {
          label: review?.label ?? '定时复盘',
          dueCount: dueReviewCount,
          readyExperimentsCount: readyExpCount,
          summary:
            [
              dueReviewCount > 0 ? `${dueReviewCount} 站到期复盘` : '',
              readyExpCount > 0 ? `${readyExpCount} 项实验可裁决` : '',
            ]
              .filter(Boolean)
              .join(' · ') || (review?.idleSummary ?? '今日无到期复盘'),
          ...(reviewProject ? { projectId: reviewProject.id } : {}),
          ...(review?.playbookId && pbIds.has(review.playbookId) ? { playbookId: review.playbookId } : {}),
          ...(review?.playbookParams ? { playbookParams: review.playbookParams } : {}),
          ...(review?.pluginId ? { pluginId: review.pluginId } : {}),
          ...(review?.pluginRoute ? { pluginRoute: review.pluginRoute } : {}),
          ...(review?.pluginLabel ? { pluginLabel: review.pluginLabel } : {}),
        }
      : undefined;

  // 4. Build Serene Sanctuary Study Items (ZERO badges, ZERO alerts!)
  const study = readStudyItems(args.config, args.projects);

  // 5. Build Per-Plugin Converged Badges (quiet plugins always stay at 0 / none)
  const quietPlugins = new Set(args.config.plugins.filter(p => p.quiet).map(p => p.id));
  const pluginBadges: Record<string, JarvisPluginBadge> = Object.fromEntries(
    args.config.plugins.map(p => [p.id, { pluginId: p.id, count: 0, tone: 'none' } as JarvisPluginBadge]),
  );
  for (const d of trimmedDecisions) {
    if (!d.pluginId || quietPlugins.has(d.pluginId) || !isJarvisActionable(d)) continue;
    const entry = pluginBadges[d.pluginId] ?? { pluginId: d.pluginId, count: 0, tone: 'none' };
    entry.count += 1;
    if (d.severity === 'urgent') entry.tone = 'danger';
    else if (entry.tone !== 'danger') entry.tone = 'warn';
    pluginBadges[d.pluginId] = entry;
  }

  // 6. Metrics strip: every card that reports numbers, quiet sources last
  const pulse: JarvisPulseSource[] = args.cards
    .filter(c => !c.degraded && (c.metrics?.length ?? 0) > 0)
    .map(c => {
      const src = findJarvisSource(args.config.jarvis, c);
      return {
        cardId: c.id,
        sourceId: c.sourceId,
        label: c.title,
        metrics: c.metrics ?? [],
        ...(c.updatedAt ? { updatedAt: c.updatedAt } : {}),
        ...(src?.quiet ? { quiet: true } : {}),
        ...(c.stale ? { stale: true } : {}),
        ...(src?.pluginId ? { pluginId: src.pluginId } : {}),
        ...(src?.pluginRoute ? { pluginRoute: src.pluginRoute } : {}),
        ...(src?.pluginLabel ? { pluginLabel: src.pluginLabel } : {}),
      };
    })
    .sort((a, b) => Number(Boolean(a.quiet)) - Number(Boolean(b.quiet)));

  // 7. Calm 1-Line Executive Headline
  const actionableTotal =
    args.pendingApprovalCount +
    args.missedScheduleCount +
    args.stalledRunCount +
    args.orphanTaintedLockCount +
    args.needsYouTaskCount +
    trimmedDecisions.filter(isJarvisActionable).length;
  const routineCount = trimmedDecisions.filter(d => !isJarvisActionable(d)).length;
  const attentionSites = launchpad.filter(s => s.needsAttention && (s.liveState !== 'done' || s.checkpointDue)).length;
  const greenSites = launchpad.filter(s => !s.needsAttention && s.probeStatus === 'green').length;
  const allClear = actionableTotal === 0 && attentionSites === 0;

  const parts: string[] = [];
  if (actionableTotal > 0) parts.push(`${actionableTotal} 件要你处理`);
  if (attentionSites > 0) parts.push(`${attentionSites} 站待发车`);
  if (routineCount > 0) parts.push(`${routineCount} 项例行`);
  if (greenSites > 0) parts.push(`其余 ${greenSites} 站探针全绿`);
  const headline =
    parts.length > 0 ? parts.join(' · ') : '今日全绿，暂无需要你拍板的事项';

  return {
    headline,
    allClear,
    actionableTotal,
    desktopOnlyTotal: args.stalledRunCount + args.orphanTaintedLockCount,
    decisions: trimmedDecisions,
    snoozedCount,
    launchpad,
    probesRunning: args.probeManager.isRunning(),
    ...(args.probeManager.getLastRunAt() ? { probesLastRunAt: args.probeManager.getLastRunAt() } : {}),
    ...(reviewLaunch ? { reviewLaunch } : {}),
    study,
    pluginBadges,
    pulse,
  };
}

// ---- 5. Mobile Projection (Positive-Whitelist Redaction) ----

export function projectJarvisForMobile(
  jarvis: JarvisSnapshot | undefined,
  mobilePlaybookIds: ReadonlySet<string>,
  scrub: (s: string | undefined) => string | undefined,
  hiddenMissedCount: number,
): JarvisSnapshot | undefined {
  if (!jarvis) return undefined;
  return {
    headline: scrub(jarvis.headline) ?? '',
    allClear: jarvis.allClear,
    actionableTotal: jarvis.actionableTotal,
    desktopOnlyTotal: jarvis.desktopOnlyTotal + hiddenMissedCount,
    decisions: jarvis.decisions.map(d => ({
      id: d.id,
      source: d.source,
      category: d.category,
      severity: d.severity,
      title: scrub(d.title) ?? '',
      ...(d.detail ? { detail: scrub(d.detail) } : {}),
      ...(d.badge ? { badge: scrub(d.badge) } : {}),
      ...(d.nonIdempotent ? { nonIdempotent: true } : {}),
      ...(d.undoHint ? { undoHint: scrub(d.undoHint) } : {}),
      ...(d.projectId ? { projectId: d.projectId } : {}),
      ...(d.projectName ? { projectName: scrub(d.projectName) } : {}),
      ...(d.playbookId && mobilePlaybookIds.has(d.playbookId) ? { playbookId: d.playbookId } : {}),
      ...(d.launchLabel ? { launchLabel: scrub(d.launchLabel) } : {}),
      ...(d.liveState ? { liveState: d.liveState } : {}),
      ...(d.linkedTaskId ? { linkedTaskId: d.linkedTaskId } : {}),
      // pluginId, pluginRoute, connectorId, linkedSessionId intentionally omitted on mobile
      updatedAt: d.updatedAt,
    })),
    snoozedCount: jarvis.snoozedCount,
    launchpad: jarvis.launchpad.map(s => ({
      projectId: s.projectId,
      projectName: scrub(s.projectName) ?? '',
      ...(s.domain ? { domain: scrub(s.domain) } : {}),
      ...(s.tier ? { tier: scrub(s.tier) } : {}),
      probeStatus: s.probeStatus,
      ...(s.probeSummary ? { probeSummary: scrub(s.probeSummary) } : {}),
      ...(s.todayRule ? { todayRule: scrub(s.todayRule) } : {}),
      ...(s.probeUpdatedAt ? { probeUpdatedAt: s.probeUpdatedAt } : {}),
      needsAttention: s.needsAttention,
      ...(s.attentionReason ? { attentionReason: scrub(s.attentionReason) } : {}),
      ...(s.checkpointDue ? { checkpointDue: true } : {}),
      hasProbeScript: s.hasProbeScript,
      liveState: s.liveState,
      ...(s.linkedTaskId ? { linkedTaskId: s.linkedTaskId } : {}),
      ...(s.playbookId && mobilePlaybookIds.has(s.playbookId) ? { playbookId: s.playbookId } : {}),
      // linkedSessionId intentionally omitted on mobile
    })),
    probesRunning: jarvis.probesRunning,
    ...(jarvis.probesLastRunAt ? { probesLastRunAt: jarvis.probesLastRunAt } : {}),
    ...(jarvis.reviewLaunch
      ? {
          reviewLaunch: {
            label: scrub(jarvis.reviewLaunch.label) ?? '',
            dueCount: jarvis.reviewLaunch.dueCount,
            readyExperimentsCount: jarvis.reviewLaunch.readyExperimentsCount,
            summary: scrub(jarvis.reviewLaunch.summary) ?? '',
            ...(jarvis.reviewLaunch.projectId ? { projectId: jarvis.reviewLaunch.projectId } : {}),
            ...(jarvis.reviewLaunch.playbookId && mobilePlaybookIds.has(jarvis.reviewLaunch.playbookId)
              ? { playbookId: jarvis.reviewLaunch.playbookId }
              : {}),
            // playbookParams / plugin link omitted on mobile
          },
        }
      : {}),
    study: jarvis.study.map(st => ({
      id: st.id,
      label: scrub(st.label) ?? '',
      title: scrub(st.title) ?? '',
      subtitle: scrub(st.subtitle) ?? '',
      ...(st.projectId ? { projectId: st.projectId } : {}),
      ...(st.updatedAt ? { updatedAt: st.updatedAt } : {}),
      // plugin link / prompt omitted on mobile
    })),
    // pluginBadges / pulse omitted on mobile
  };
}
