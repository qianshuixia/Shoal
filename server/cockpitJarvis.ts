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
  JarvisAlertCategory,
  JarvisAlertSeverity,
  JarvisDecisionItem,
  JarvisLaunchpadSite,
  JarvisPluginBadge,
  JarvisProbeStatus,
  JarvisReviewLaunch,
  JarvisSnapshot,
  JarvisStudyItem,
  Project,
  SessionInfo,
  Task,
} from '../shared/protocol.ts';
import type { LoadedCockpitConfig } from './cockpitConfig.ts';
import { formatDatePartsInTz, nextDayStr } from './cockpitButler.ts';
import { atomicWriteJsonFile, killProcessTree } from './cockpitLock.ts';
import type { CockpitRunRecord } from './cockpitRuns.ts';

const PROBE_TIMEOUT_MS = 25_000;
const PROBE_CONCURRENCY = 4;
const PROBE_DISCOVERY_TTL_MS = 30_000;
const MAX_DECISIONS = 24;
const PASSIVE_RULE_RE = /0\s*分钟|免打卡|休整|静置保活|无需人工/;

// ---- 1. Snooze Store (<stateDir>/cockpit/snoozes.json) ----

interface SnoozeEntry {
  until: number;
  updatedAt: number;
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

  isSnoozed(id: string, nowMs: number): boolean {
    const entry = this.items[id];
    if (!entry) return false;
    if (entry.until <= nowMs) {
      delete this.items[id];
      this.save(false);
      return false;
    }
    return true;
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

  snooze(id: string, mode: '4h' | 'tomorrow', nowMs: number, timezone: string): number {
    const key = id.trim().slice(0, 180);
    if (!key) return nowMs;
    const until = mode === '4h' ? nowMs + 4 * 3600_000 : this.computeTomorrowMorningMs(nowMs, timezone);
    const prev = { ...this.items };
    this.items[key] = { until, updatedAt: nowMs };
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

// ---- 3. Serene Sanctuary Study Reader (Guoxue + Overseas Learning) ----

const KNOWN_LEARNING_TITLES: Record<string, string> = {
  yu_guangzhong_chinese_norms: '余光中 · 论中文之常态与变态',
};

const KNOWN_COURSE_TITLES: Record<string, string> = {
  'webcafe-newbie': 'Web.Cafe 出海新手路径',
};

function resolveKnowledgeBaseRoot(config: LoadedCockpitConfig): string | null {
  const candidates: string[] = [];
  if (config.projectsRegistry?.path) {
    // .../knowledge-base/work/projects.yaml -> .../knowledge-base
    candidates.push(path.dirname(path.dirname(config.projectsRegistry.path)));
  }
  if (config.compiledMemory?.dir) {
    // .../knowledge-base/work/compiled -> .../knowledge-base
    candidates.push(path.dirname(path.dirname(config.compiledMemory.dir)));
  }
  for (const dir of candidates) {
    try {
      if (fs.existsSync(path.join(dir, 'learning'))) return dir;
    } catch {
      // ignore
    }
  }
  return null;
}

function fmtShortIsoDay(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const m = raw.match(/(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[2]}-${m[3]}` : '';
}

export function readFuxiStudyItems(
  config: LoadedCockpitConfig,
  projects: readonly Project[],
): JarvisStudyItem[] {
  const kbRoot = resolveKnowledgeBaseRoot(config);
  if (!kbRoot) return [];

  const kbRootNorm = path.resolve(kbRoot).replace(/\\/g, '/').toLowerCase();
  const kbParentNorm = path.dirname(kbRootNorm);
  const wikiProject = projects.find(p => {
    const norm = path.resolve(p.path).replace(/\\/g, '/').toLowerCase();
    return (
      norm === kbRootNorm
      || norm === kbParentNorm
      || kbRootNorm.startsWith(`${norm}/`)
      || p.name.includes('知识库')
    );
  });

  const out: JarvisStudyItem[] = [];

  // 1) Guoxue / Classical writing & literature learning (learning/progress.json)
  const prog = safeReadJson(path.join(kbRoot, 'learning', 'progress.json'));
  const itemsObj = prog?.items && typeof prog.items === 'object' && !Array.isArray(prog.items)
    ? (prog.items as Record<string, Record<string, unknown>>)
    : null;
  if (itemsObj) {
    const entries = Object.entries(itemsObj)
      .filter(([, v]) => v && typeof v === 'object')
      .sort((a, b) => Date.parse(String(b[1].updated_at ?? '')) - Date.parse(String(a[1].updated_at ?? '')));
    const active = entries.find(([, v]) => v.status === 'learning') ?? entries[0];
    if (active) {
      const [itemId, val] = active;
      const pct = typeof val.progress_pct === 'number' ? `${Math.round(val.progress_pct)}%` : '';
      const day = fmtShortIsoDay(val.updated_at);
      const title = KNOWN_LEARNING_TITLES[itemId] ?? itemId.replaceAll('_', ' ');
      const parts = [pct ? `已读 ${pct}` : '', day ? `上次 ${day}` : ''].filter(Boolean);
      const ts = Date.parse(String(val.updated_at ?? ''));
      out.push({
        id: 'guoxue',
        label: '国学研习',
        title,
        subtitle: parts.length > 0 ? parts.join(' · ') : '继续上次停驻篇章',
        pluginId: 'fuxi-kb',
        pluginRoute: '#/learning',
        ...(wikiProject ? { projectId: wikiProject.id } : {}),
        ...(Number.isFinite(ts) ? { updatedAt: ts } : {}),
      });
    }
  } else {
    out.push({
      id: 'guoxue',
      label: '国学研习',
      title: '国学文心与声律研习',
      subtitle: '随时进入研习中心继续阅读',
      pluginId: 'fuxi-kb',
      pluginRoute: '#/learning',
      ...(wikiProject ? { projectId: wikiProject.id } : {}),
    });
  }

  // 2) Overseas / SEO course learning (learning/course_progress.json)
  const courseProg = safeReadJson(path.join(kbRoot, 'learning', 'course_progress.json'));
  const coursesObj = courseProg?.courses && typeof courseProg.courses === 'object' && !Array.isArray(courseProg.courses)
    ? (courseProg.courses as Record<string, Record<string, unknown>>)
    : null;
  if (coursesObj) {
    const courseEntries = Object.entries(coursesObj);
    const first = courseEntries[0];
    if (first) {
      const [cid, val] = first;
      const doneObj = val.done && typeof val.done === 'object' ? (val.done as Record<string, unknown>) : {};
      const doneCount = Object.keys(doneObj).length;
      const last = val.last && typeof val.last === 'object' ? (val.last as Record<string, unknown>) : {};
      const stageId = typeof last.stage_id === 'string' && last.stage_id ? last.stage_id.toUpperCase() : 'S0';
      const day = fmtShortIsoDay(last.at);
      const parts = [`阶段 ${stageId}`, `已完成 ${doneCount} 节`, day ? `上次 ${day}` : ''].filter(Boolean);
      const ts = Date.parse(String(last.at ?? ''));
      out.push({
        id: 'overseas',
        label: '出海学习',
        title: KNOWN_COURSE_TITLES[cid] ?? cid,
        subtitle: parts.join(' · '),
        pluginId: 'fuxi-kb',
        pluginRoute: '#/course',
        ...(wikiProject ? { projectId: wikiProject.id } : {}),
        ...(Number.isFinite(ts) ? { updatedAt: ts } : {}),
      });
    }
  }

  return out;
}

// ---- 4. Converged Jarvis Snapshot Builder ----

function hashKey(s: string): string {
  return crypto.createHash('sha256').update(s).digest('hex').slice(0, 10);
}

function classifyCardItemForJarvis(
  card: CockpitCardView,
  item: CockpitCardItem,
): {
  include: boolean;
  source: JarvisDecisionItem['source'];
  category: JarvisAlertCategory;
  severity: JarvisAlertSeverity;
  pluginId?: string;
  pluginRoute?: string;
  pluginLabel?: string;
  playbookId?: string;
  launchLabel?: string;
} {
  const sid = card.sourceId.toLowerCase();
  const cid = card.id.toLowerCase();
  const badge = (item.badge ?? '').trim();
  const title = item.title;

  // Never surface fuxi memory / knowledge base items into L1 urgent decisions or top-bar badges (Sanctuary isolation)
  if (sid === 'fuxi-memory' || cid.startsWith('fuxi')) {
    return {
      include: false,
      source: 'fuxi',
      category: 'exception',
      severity: 'info',
    };
  }

  // Linkbase: exception-first! Silence normal green overviews; surface ONLY real anomalies.
  if (sid.startsWith('linkbase') || cid.startsWith('linkbase')) {
    const isAnomaly =
      item.category === 'backlink_anomaly' ||
      item.tone === 'danger' ||
      card.severity === 'urgent' ||
      /异常|卡死|断崖|未回写|缺Profile|冲突|停用/.test(`${title} ${badge}`);
    return {
      include: isAnomaly,
      source: 'linkbase',
      category: item.category ?? 'backlink_anomaly',
      severity: item.tone === 'danger' || card.severity === 'urgent' ? 'urgent' : 'warn',
      pluginId: item.pluginId ?? 'linkbase',
      pluginRoute: item.pluginRoute ?? '#/',
      pluginLabel: '看外链',
      playbookId: item.playbookId,
      launchLabel: item.launchLabel ?? '排障发车',
    };
  }

  // Site Data Hub: surface ONLY due reviews, ready experiments, P0/P1 growth actions, radar/health alerts
  if (sid === 'site-data-hub' || cid.startsWith('site-hub') || cid.startsWith('site-review')) {
    const isReadyExp = item.category === 'experiment_ready' || /可裁决/.test(`${badge} ${title}`);
    const isDueReview = item.category === 'review_due' || /到期复盘|今日到期/.test(`${badge} ${title}`);
    const isRadar = item.category === 'radar' || /雷达|SERP|竞品/.test(`${badge} ${title}`);
    const isAlert = item.tone === 'danger' || item.tone === 'warn' || badge === 'P0' || badge === 'P1' || badge === '告警' || badge === '提醒';
    const include = isReadyExp || isDueReview || isRadar || isAlert;
    const category: JarvisAlertCategory =
      item.category ??
      (isReadyExp ? 'experiment_ready' : isDueReview ? 'review_due' : isRadar ? 'radar' : 'exception');
    const severity: JarvisAlertSeverity =
      item.tone === 'danger' || badge === 'P0' || badge === '告警' ? 'urgent' : 'warn';
    const pluginRoute =
      item.pluginRoute ?? (isReadyExp || isDueReview ? '#review' : isRadar ? '#radar' : '#overview');
    return {
      include,
      source: 'site-data-hub',
      category,
      severity,
      pluginId: item.pluginId ?? 'site-data-hub',
      pluginRoute,
      pluginLabel: '看数据中台',
      playbookId:
        item.playbookId ??
        (isReadyExp || isDueReview ? 'launch-site-review-cli' : 'launch-daily-growth-cli'),
      launchLabel: item.launchLabel ?? (isReadyExp || isDueReview ? '一键复盘' : '一键处理'),
    };
  }

  // Creator Ops (WeChat Channels / Zhihu): ONLY surface urgent/warn or explicitly due today items
  if (sid === 'wechat-channels' || sid === 'zhihu-ops' || cid.startsWith('wechat-channels') || cid.startsWith('zhihu-ops')) {
    const isActionable =
      item.tone === 'danger' ||
      item.tone === 'warn' ||
      card.severity === 'urgent' ||
      card.severity === 'warn' ||
      /今日|断更|复盘到期|待发表|待贴定稿/.test(`${badge} ${title}`);
    return {
      include: isActionable,
      source: 'creator-ops',
      category: item.category ?? 'creator_due',
      severity: item.tone === 'danger' || card.severity === 'urgent' ? 'urgent' : 'warn',
      pluginId: item.pluginId ?? 'creator-ops',
      pluginRoute: item.pluginRoute ?? '#/',
      pluginLabel: '看创作看板',
      playbookId: item.playbookId ?? card.suggestedPlaybook?.playbookId,
      launchLabel: item.launchLabel ?? '去推进',
    };
  }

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
  playbooks: readonly CockpitPlaybookView[];
  allRuns: readonly CockpitRunRecord[];
  pendingApprovalCount: number;
  missedScheduleCount: number;
  stalledRunCount: number;
  needsYouTaskCount: number;
  probeManager: JarvisSiteProbeManager;
  snoozeStore: JarvisSnoozeStore;
}): JarvisSnapshot {
  const { date: todayDate } = formatDatePartsInTz(args.now, args.timezone);
  const projectById = new Map(args.projects.map(p => [p.id, p]));
  const taskById = new Map(args.tasks.map(t => [t.id, t]));
  const sessById = new Map(args.sessions.map(s => [s.id, s]));
  const pbIds = new Set(args.playbooks.map(p => p.id));

  // Locate data-hub project (google-data-analysis) if registered
  const dataHubProject = args.projects.find(p => {
    const norm = p.path.replace(/\\/g, '/').toLowerCase();
    return norm.endsWith('/google-data-analysis') || p.name.toLowerCase() === 'google-data-analysis';
  });

  // Index today's daily-checklist runs & active tasks per projectId
  const siteLiveMap = new Map<string, { state: ButlerLiveState; taskId?: string; sessionId?: string }>();
  const rankLive = (s: ButlerLiveState): number =>
    s === 'needs_you' ? 5 : s === 'running' ? 4 : s === 'review' ? 3 : s === 'done' ? 2 : s === 'failed' ? 1 : 0;

  for (const r of args.allRuns) {
    if (!r.projectId) continue;
    const isDailyGrowth =
      r.playbookId === 'launch-daily-growth-cli' || r.playbookId === 'jarvis-daily-checklist';
    if (!isDailyGrowth) continue;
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
  const seenDecisionIds = new Set<string>();

  const pushDecision = (d: JarvisDecisionItem) => {
    if (seenDecisionIds.has(d.id)) return;
    seenDecisionIds.add(d.id);
    rawDecisions.push(d);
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
      attentionReason = '每日增长执行中';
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
      // Has an active non-zero-minute daily rule today (e.g. IndieDirs W1 weekday micro-audit)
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
      hasProbeScript: Boolean(site.probeScriptPath),
      liveState,
      ...(live?.taskId ? { linkedTaskId: live.taskId } : {}),
      ...(live?.sessionId ? { linkedSessionId: live.sessionId } : {}),
      ...(pbIds.has('launch-daily-growth-cli') ? { playbookId: 'launch-daily-growth-cli' } : {}),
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
        ...(pbIds.has('launch-daily-growth-cli') ? { playbookId: 'launch-daily-growth-cli' } : {}),
        launchLabel: '一键修复',
        pluginId: 'site-data-hub',
        pluginRoute: '#warroom',
        pluginLabel: '看作战室',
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
  let dueReviewCount = 0;
  let readyExpCount = 0;

  for (const card of args.cards) {
    // Hard Sanctuary rule: fuxi-memory / fuxi-kb NEVER enters L1 decisions or top-bar badge, even when degraded
    const cardSid = card.sourceId.toLowerCase();
    const cardCid = card.id.toLowerCase();
    if (cardSid === 'fuxi-memory' || cardCid.startsWith('fuxi')) continue;

    if (card.degraded) {
      pushDecision({
        id: `cockpit:${card.sourceId}:degraded`,
        source: 'cockpit',
        category: 'exception',
        severity: 'warn',
        title: `${card.sourceName || card.title} · 连接器异常`,
        detail: card.summary,
        badge: '采集异常',
        updatedAt: card.updatedAt ?? args.now,
      });
      continue;
    }

    const items = card.items ?? [];
    if (items.length === 0) {
      // Card without items only enters L1 if severity is urgent (or linkbase/creator warn)
      const isFuxi = card.sourceId.toLowerCase() === 'fuxi-memory' || card.id.toLowerCase().startsWith('fuxi');
      if (!isFuxi && card.severity === 'urgent') {
        const src: JarvisDecisionItem['source'] = card.sourceId.startsWith('linkbase')
          ? 'linkbase'
          : card.sourceId === 'site-data-hub'
            ? 'site-data-hub'
            : card.sourceId === 'wechat-channels' || card.sourceId === 'zhihu-ops'
              ? 'creator-ops'
              : 'cockpit';
        pushDecision({
          id: `${src}:${card.id}:urgent`,
          source: src,
          category: src === 'linkbase' ? 'backlink_anomaly' : 'exception',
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
          ...(src === 'linkbase'
            ? { pluginId: 'linkbase', pluginRoute: '#/', pluginLabel: '看外链' }
            : src === 'site-data-hub'
              ? { pluginId: 'site-data-hub', pluginRoute: '#overview', pluginLabel: '看数据中台' }
              : src === 'creator-ops'
                ? { pluginId: 'creator-ops', pluginRoute: '#/', pluginLabel: '看创作看板' }
                : {}),
          updatedAt: card.updatedAt ?? args.now,
        });
      }
      continue;
    }

    for (const item of items) {
      const cls = classifyCardItemForJarvis(card, item);
      if (!cls.include) continue;
      if (cls.category === 'review_due') dueReviewCount += 1;
      if (cls.category === 'experiment_ready') readyExpCount += 1;

      const proj = item.projectId ? projectById.get(item.projectId) : undefined;
      const effectiveProjectId =
        proj?.id ??
        (cls.source === 'site-data-hub' && (cls.category === 'review_due' || cls.category === 'experiment_ready')
          ? dataHubProject?.id
          : undefined);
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
    if (args.snoozeStore.isSnoozed(d.id, args.now)) {
      snoozedCount += 1;
      continue;
    }
    activeDecisions.push(d);
  }

  const sevRank = (s: JarvisAlertSeverity): number => (s === 'urgent' ? 3 : s === 'warn' ? 2 : 1);
  activeDecisions.sort((a, b) => sevRank(b.severity) - sevRank(a.severity) || b.updatedAt - a.updatedAt);
  const trimmedDecisions = activeDecisions.slice(0, MAX_DECISIONS);

  // 3. Build Data Hub Review Launch summary
  const reviewLaunch: JarvisReviewLaunch | undefined =
    dataHubProject || dueReviewCount > 0 || readyExpCount > 0
      ? {
          dueCount: dueReviewCount,
          readyExperimentsCount: readyExpCount,
          summary:
            dueReviewCount > 0 || readyExpCount > 0
              ? [
                  dueReviewCount > 0 ? `${dueReviewCount} 站到期复盘` : '',
                  readyExpCount > 0 ? `${readyExpCount} 项实验可裁决` : '',
                ]
                  .filter(Boolean)
                  .join(' · ')
              : '今日无到期复盘，可按需在数据中台巡检',
          ...(dataHubProject ? { projectId: dataHubProject.id } : {}),
          ...(pbIds.has('launch-site-review-cli') ? { playbookId: 'launch-site-review-cli' } : {}),
          pluginId: 'site-data-hub',
          pluginRoute: '#review',
        }
      : undefined;

  // 4. Build Serene Sanctuary Study Items (ZERO badges, ZERO alerts!)
  const study = readFuxiStudyItems(args.config, args.projects);

  // 5. Build Per-Plugin Converged Badges (fuxi-kb ALWAYS 0 / none!)
  const pluginBadges: Record<string, JarvisPluginBadge> = {
    'site-data-hub': { pluginId: 'site-data-hub', count: 0, tone: 'none' },
    linkbase: { pluginId: 'linkbase', count: 0, tone: 'none' },
    'creator-ops': { pluginId: 'creator-ops', count: 0, tone: 'none' },
    'fuxi-kb': { pluginId: 'fuxi-kb', count: 0, tone: 'none' },
  };
  for (const d of trimmedDecisions) {
    if (!d.pluginId || d.pluginId === 'fuxi-kb') continue;
    const entry = pluginBadges[d.pluginId] ?? { pluginId: d.pluginId, count: 0, tone: 'none' };
    entry.count += 1;
    if (d.severity === 'urgent') entry.tone = 'danger';
    else if (entry.tone !== 'danger') entry.tone = d.severity === 'warn' ? 'warn' : 'info';
    pluginBadges[d.pluginId] = entry;
  }

  // 6. Calm 1-Line Executive Headline
  const interruptTotal =
    args.pendingApprovalCount +
    args.missedScheduleCount +
    args.stalledRunCount +
    args.needsYouTaskCount +
    trimmedDecisions.length;
  const attentionSites = launchpad.filter(s => s.needsAttention && s.liveState !== 'done').length;
  const greenSites = launchpad.filter(s => !s.needsAttention && s.probeStatus === 'green').length;
  const allClear = interruptTotal === 0 && attentionSites === 0;

  const parts: string[] = [];
  if (interruptTotal > 0) parts.push(`${interruptTotal} 项待拍板/异常`);
  if (attentionSites > 0) parts.push(`${attentionSites} 站待发车`);
  if (greenSites > 0) parts.push(`其余 ${greenSites} 站探针全绿`);
  const headline =
    parts.length > 0 ? parts.join(' · ') : '今日全绿，暂无需要你拍板的事项';

  return {
    headline,
    allClear,
    decisions: trimmedDecisions,
    snoozedCount,
    launchpad,
    probesRunning: args.probeManager.isRunning(),
    ...(args.probeManager.getLastRunAt() ? { probesLastRunAt: args.probeManager.getLastRunAt() } : {}),
    ...(reviewLaunch ? { reviewLaunch } : {}),
    study,
    pluginBadges,
  };
}

// ---- 5. Mobile Projection (Positive-Whitelist Redaction) ----

export function projectJarvisForMobile(
  jarvis: JarvisSnapshot | undefined,
  mobilePlaybookIds: ReadonlySet<string>,
  scrub: (s: string | undefined) => string | undefined,
): JarvisSnapshot | undefined {
  if (!jarvis) return undefined;
  return {
    headline: scrub(jarvis.headline) ?? '',
    allClear: jarvis.allClear,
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
      // pluginId, pluginRoute, linkedSessionId intentionally omitted on mobile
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
            dueCount: jarvis.reviewLaunch.dueCount,
            readyExperimentsCount: jarvis.reviewLaunch.readyExperimentsCount,
            summary: scrub(jarvis.reviewLaunch.summary) ?? '',
            ...(jarvis.reviewLaunch.projectId ? { projectId: jarvis.reviewLaunch.projectId } : {}),
            ...(jarvis.reviewLaunch.playbookId && mobilePlaybookIds.has(jarvis.reviewLaunch.playbookId)
              ? { playbookId: jarvis.reviewLaunch.playbookId }
              : {}),
            // pluginId / pluginRoute omitted on mobile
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
      // pluginId / pluginRoute omitted on mobile
    })),
    // pluginBadges omitted on mobile
  };
}
