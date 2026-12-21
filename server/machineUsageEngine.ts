import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  AGENT_LABEL,
  type AgentKind,
  type Settings,
  type UsageCompleteness,
  type UsageCounts,
  type UsageDailyPoint,
  type UsageDayResponse,
  type UsageDaySessionRow,
  type UsageFilterOption,
  type UsageHeatmapDay,
  type UsageHeatmapResponse,
  type UsageIndexingStatus,
  type UsageReport,
  type UsageRow,
  type UsageScope,
  type UsageUnverifiedForkEntry,
  usageTotal,
  vendorOf,
} from '../shared/protocol.ts';
import {
  estimateCountsCost,
  type ModelPrice,
  PRICING_TABLE_VERSION,
} from '../shared/pricing.ts';
import type { ShoalOwnershipSnapshot } from './usage.ts';
import {
  addCounts,
  canonicalPathKey,
  discoverCodexHomes,
  extractAgyConvId,
  extractCodexThreadId,
  findSessionOwner,
  hashProjectKey,
  isObj,
  isRelevantUsageLine,
  loadKimiWorkspacesMap,
  normPath,
  type OwnerWindow,
  parseClaudeStatsCache,
  parseCoreUsageLine,
  parseDshLine,
  parseFactorySettingsFile,
  parseGeminiSessionFile,
  parseKimiWireLine,
  type ParsedUsageEvent,
  type ParserFileState,
  readCodexStateSqlite,
  readKimiSessionMeta,
  realpathKey,
  safeProjectDisplayName,
  sanitizeUsageLabel,
  streamPlainLinesSync,
  streamZstdLines,
  zeroCounts,
} from './usageParsers.ts';

const SCHEMA_VERSION = '2';
const SLOT_MS = 15 * 60_000; // 15-minute materialized acceleration slots (aligns to every IANA timezone including +05:45 / +05:30)
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const FAST_SCAN_WINDOW_MS = 7 * DAY_MS;
const COMMIT_BATCH_FILES = 5;
const CORRUPT_SQLITE_RE = /corrupt|malformed|not a database|file is not a database|sqlite_corrupt|sqlite_notadb/i;

export interface MachineUsageEngineOptions {
  stateDir: string;
  dbPath?: string; // optional override (used internally for non-blocking shadow rescan)
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  now?: () => number;
  settings?: Settings | null;
  localTz?: string;
}

export interface UsageQueryParams {
  from: number | null;
  to: number | null;
  scope: UsageScope;
  tz: string;
  agent?: string | null;
  project?: string | null;
  account?: string | null;
}

export interface HeatmapQueryParams {
  scope: UsageScope;
  tz: string;
  days?: number;
  agent?: string | null;
  project?: string | null;
  account?: string | null;
}

export interface DayQueryParams {
  day: string; // YYYY-MM-DD
  scope: UsageScope;
  tz: string;
  agent?: string | null;
  project?: string | null;
  account?: string | null;
  page?: number;
  pageSize?: number;
}

interface DiscoveredFile {
  canonicalId: string;
  filePath: string;
  sourceAgent: AgentKind;
  account: string;
  format: 'claude' | 'codex_jsonl' | 'codex_zst' | 'agy' | 'pi' | 'kimi' | 'gemini' | 'droid' | 'dsh';
  mtimeMs: number;
  size: number;
  threadId?: string;
  sessionDir?: string;
  sessionKey?: string;
}

interface ScannedFileRow {
  file_id: number;
  canonical_id: string;
  file_path: string;
  source_agent: string;
  account: string;
  mtime_ms: number;
  size: number;
  byte_offset: number;
  records: number;
  last_model: string;
  last_total: number;
  legacy_seq: number;
  cwd: string;
  project_key: string;
  project_label: string;
  session_id: string;
  title: string;
  archived: number;
}

function hashKey16(key: string): Uint8Array {
  return new Uint8Array(crypto.createHash('sha256').update(key).digest().subarray(0, 16));
}

function slotFloor(ts: number): number {
  return Math.floor(ts / SLOT_MS) * SLOT_MS;
}

function hasStepInRanges(ranges: readonly [number, number][] | undefined, step: number): boolean {
  if (!ranges?.length) return false;
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const [a, b] = ranges[mid];
    if (step < a) hi = mid - 1;
    else if (step > b) lo = mid + 1;
    else return true;
  }
  return false;
}

export function normalizeTimeZone(tz?: string | null): string {
  const candidate = (tz ?? '').trim();
  if (candidate) {
    try {
      new Intl.DateTimeFormat('en-CA', { timeZone: candidate }).format(0);
      return candidate;
    } catch {
      // fall through
    }
  }
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export class TimeZoneHelper {
  private readonly tz: string;
  private readonly dayFmt: Intl.DateTimeFormat;
  private readonly partsFmt: Intl.DateTimeFormat;
  private readonly slotDayCache = new Map<number, string>();
  private readonly dayStartCache = new Map<string, number>();
  private readonly slotLocalHourCache = new Map<number, number>();

  constructor(tz: string) {
    this.tz = normalizeTimeZone(tz);
    this.dayFmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: this.tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    this.partsFmt = new Intl.DateTimeFormat('en-US', {
      timeZone: this.tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
  }

  dayOf(ms: number): string {
    const slot = slotFloor(ms);
    let d = this.slotDayCache.get(slot);
    if (d === undefined) {
      d = this.dayFmt.format(slot);
      if (this.slotDayCache.size > 50_000) this.slotDayCache.clear();
      this.slotDayCache.set(slot, d);
    }
    return d;
  }

  exactDayOf(ms: number): string {
    return this.dayFmt.format(ms);
  }

  /** Computes exact UTC ms epoch of local 00:00:00 for YYYY-MM-DD in this IANA timezone (DST & non-integer offset safe). */
  startOfDayMs(day: string): number {
    const cached = this.dayStartCache.get(day);
    if (cached !== undefined) return cached;
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
    if (!m) return Date.parse(`${day}T00:00:00Z`) || 0;
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const da = Number(m[3]);
    let guess = Date.UTC(y, mo - 1, da, 0, 0, 0);
    for (let i = 0; i < 3; i++) {
      const parts = this.partsFmt.formatToParts(guess);
      const map: Record<string, number> = {};
      for (const p of parts) {
        if (p.type !== 'literal') map[p.type] = Number(p.value);
      }
      const asUtc = Date.UTC(
        map.year,
        (map.month || 1) - 1,
        map.day || 1,
        map.hour === 24 ? 0 : map.hour || 0,
        map.minute || 0,
        map.second || 0,
      );
      const targetUtc = Date.UTC(y, mo - 1, da, 0, 0, 0);
      const diff = asUtc - targetUtc;
      if (diff === 0) break;
      guess -= diff;
    }
    if (this.dayStartCache.size > 4000) this.dayStartCache.clear();
    this.dayStartCache.set(day, guess);
    return guess;
  }

  /**
   * Computes exact UTC ms epoch of the local clock hour start containing `ms` (handles +05:30, +05:45, +12:45, DST).
   * For Asia/Kathmandu (+05:45), 18:20Z -> 18:15Z (local 00:00).
   */
  startOfLocalHourMs(ms: number): number {
    const slot = slotFloor(ms);
    let hStart = this.slotLocalHourCache.get(slot);
    if (hStart !== undefined) return hStart;
    const parts = this.partsFmt.formatToParts(slot);
    let minute = 0;
    let second = 0;
    for (const p of parts) {
      if (p.type === 'minute') minute = Number(p.value);
      else if (p.type === 'second') second = Number(p.value);
    }
    hStart = slot - minute * 60_000 - second * 1000;
    if (this.slotLocalHourCache.size > 50_000) this.slotLocalHourCache.clear();
    this.slotLocalHourCache.set(slot, hStart);
    return hStart;
  }

  nextDay(day: string): string {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
    if (!m) return day;
    const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + 1));
    return dt.toISOString().slice(0, 10);
  }

  addDays(day: string, delta: number): string {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
    if (!m) return day;
    const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + delta));
    return dt.toISOString().slice(0, 10);
  }

  localHourOf(ms: number): number {
    const parts = this.partsFmt.formatToParts(ms);
    for (const p of parts) {
      if (p.type === 'hour') {
        const h = Number(p.value);
        return h === 24 ? 0 : h;
      }
    }
    return 0;
  }

  isIntegerHourOffsetAt(ms: number): boolean {
    const parts = this.partsFmt.formatToParts(ms);
    for (const p of parts) {
      if (p.type === 'minute') return Number(p.value) === 0;
    }
    return true;
  }
}

function initSchema(db: DatabaseSync): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA temp_store = MEMORY;
    PRAGMA foreign_keys = OFF;

    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS scanned_files (
      file_id INTEGER PRIMARY KEY AUTOINCREMENT,
      canonical_id TEXT NOT NULL UNIQUE,
      file_path TEXT NOT NULL,
      source_agent TEXT NOT NULL,
      account TEXT NOT NULL,
      mtime_ms INTEGER NOT NULL,
      size INTEGER NOT NULL,
      byte_offset INTEGER NOT NULL DEFAULT 0,
      records INTEGER NOT NULL DEFAULT 0,
      last_model TEXT NOT NULL DEFAULT '',
      last_total INTEGER NOT NULL DEFAULT 0,
      legacy_seq INTEGER NOT NULL DEFAULT 0,
      cwd TEXT NOT NULL DEFAULT '',
      project_key TEXT NOT NULL DEFAULT '',
      project_label TEXT NOT NULL DEFAULT '',
      session_id TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      archived INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_scanned_files_path ON scanned_files(file_path);
    CREATE INDEX IF NOT EXISTS idx_scanned_files_agent ON scanned_files(source_agent, archived);

    CREATE TABLE IF NOT EXISTS request_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_id INTEGER NOT NULL,
      dedupe_hash BLOB,
      scope TEXT NOT NULL,
      completeness TEXT NOT NULL,
      granularity TEXT NOT NULL,
      calendar_day TEXT,
      ts_ms INTEGER NOT NULL,
      slot_ms INTEGER NOT NULL,
      agent TEXT NOT NULL,
      account TEXT NOT NULL,
      model TEXT NOT NULL,
      project_key TEXT NOT NULL,
      project_label TEXT NOT NULL,
      session_id TEXT NOT NULL,
      title TEXT NOT NULL,
      input INTEGER NOT NULL,
      output INTEGER NOT NULL,
      cache_read INTEGER NOT NULL,
      cache_write INTEGER NOT NULL,
      reasoning INTEGER NOT NULL,
      unallocated INTEGER NOT NULL DEFAULT 0,
      requests INTEGER NOT NULL,
      agy_step INTEGER,
      task_id TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_req_ts ON request_events(ts_ms);
    CREATE INDEX IF NOT EXISTS idx_req_slot ON request_events(slot_ms);
    CREATE INDEX IF NOT EXISTS idx_req_file ON request_events(file_id);
    CREATE INDEX IF NOT EXISTS idx_req_scope_day ON request_events(scope, calendar_day);
    CREATE INDEX IF NOT EXISTS idx_req_cal_day ON request_events(calendar_day);
    CREATE INDEX IF NOT EXISTS idx_req_dedupe ON request_events(dedupe_hash);
    CREATE INDEX IF NOT EXISTS idx_req_session_ts ON request_events(session_id, ts_ms);

    CREATE TABLE IF NOT EXISTS request_ledger (
      key_hash BLOB PRIMARY KEY,
      event_id INTEGER NOT NULL,
      file_id INTEGER NOT NULL,
      scope TEXT NOT NULL,
      replace_mode TEXT NOT NULL,
      input INTEGER NOT NULL DEFAULT 0,
      output INTEGER NOT NULL DEFAULT 0,
      cache_read INTEGER NOT NULL DEFAULT 0,
      cache_write INTEGER NOT NULL DEFAULT 0,
      reasoning INTEGER NOT NULL DEFAULT 0
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS usage_slots (
      slot_ms INTEGER NOT NULL,
      scope TEXT NOT NULL,
      completeness TEXT NOT NULL,
      calendar_day TEXT NOT NULL,
      agent TEXT NOT NULL,
      account TEXT NOT NULL,
      model TEXT NOT NULL,
      project_key TEXT NOT NULL,
      project_label TEXT NOT NULL,
      input INTEGER NOT NULL,
      output INTEGER NOT NULL,
      cache_read INTEGER NOT NULL,
      cache_write INTEGER NOT NULL,
      reasoning INTEGER NOT NULL,
      unallocated INTEGER NOT NULL,
      requests INTEGER NOT NULL,
      PRIMARY KEY (slot_ms, scope, completeness, calendar_day, agent, account, model, project_key)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_slots_time ON usage_slots(slot_ms);
    CREATE INDEX IF NOT EXISTS idx_slots_calday ON usage_slots(calendar_day);

    CREATE TABLE IF NOT EXISTS session_activity (
      slot_ms INTEGER NOT NULL,
      session_id TEXT NOT NULL,
      agent TEXT NOT NULL,
      account TEXT NOT NULL,
      project_key TEXT NOT NULL,
      scope TEXT NOT NULL,
      PRIMARY KEY (slot_ms, session_id, scope)
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS covered_threads (
      thread_id TEXT PRIMARY KEY,
      account TEXT NOT NULL,
      covered_tokens INTEGER NOT NULL DEFAULT 0,
      coverage_kind TEXT NOT NULL
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS unverified_forks (
      thread_id TEXT PRIMARY KEY,
      account TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      tokens_used INTEGER NOT NULL,
      source TEXT NOT NULL,
      title TEXT NOT NULL
    ) WITHOUT ROWID;
  `);

  // Non-destructive in-place schema upgrade for v1 -> v2 databases
  const reqCols = new Set(
    (db.prepare('PRAGMA table_info(request_events)').all() as Array<{ name: string }>).map((c) => c.name),
  );
  if (!reqCols.has('agy_step')) db.exec('ALTER TABLE request_events ADD COLUMN agy_step INTEGER;');
  if (!reqCols.has('task_id')) db.exec("ALTER TABLE request_events ADD COLUMN task_id TEXT NOT NULL DEFAULT '';");

  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)").run(SCHEMA_VERSION);
  db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('index_version', '1')").run();
  db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('synced_shoal_gen', '0')").run();
  db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('synced_shoal_epoch', '')").run();
}

function walkDirSafe(
  root: string,
  match: (fullPath: string, name: string) => boolean,
  out: Array<{ path: string; mtimeMs: number; size: number }> = [],
  maxDepth = 8,
  depth = 0,
): Array<{ path: string; mtimeMs: number; size: number }> {
  if (depth > maxDepth || !fs.existsSync(root)) return out;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = path.join(root, e.name);
    if (e.isDirectory()) {
      walkDirSafe(full, match, out, maxDepth, depth + 1);
    } else if (e.isFile() && match(full, e.name)) {
      try {
        const st = fs.statSync(full);
        if (st.size > 0) out.push({ path: normPath(full), mtimeMs: Math.trunc(st.mtimeMs), size: st.size });
      } catch {
        // file vanished mid-walk
      }
    }
  }
  return out;
}

export class MachineUsageEngine {
  private readonly stateDir: string;
  private readonly dbPath: string;
  private readonly homeDir: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;
  private readonly now: () => number;
  private readonly localTz: string;
  private settings: Settings | null;
  private db: DatabaseSync;
  private closed = false;

  // Live scanning & generation state
  private scanning = false;
  private scannedFilesCount = 0;
  private totalFilesCount = 0;
  private ready = false;
  private lastError: string | undefined;
  private lastShoalSnapshot: ShoalOwnershipSnapshot | null = null;
  private committedShoalSnapshot: ShoalOwnershipSnapshot | null = null;
  private failedCanonicalIds = new Set<string>();
  private corruptedCanonicalIds = new Set<string>();
  private lastDiscoveryMeta: { claudeConfigDir: string; codexHomes: { account: string; root: string }[] } | null = null;
  private heatmapCache = new Map<string, UsageHeatmapResponse>();
  private pricingOverrides: Record<string, ModelPrice> | undefined;
  private pricingOverridesMtime = -1;

  constructor(opts: MachineUsageEngineOptions) {
    this.stateDir = path.resolve(opts.stateDir);
    fs.mkdirSync(this.stateDir, { recursive: true });
    this.dbPath = opts.dbPath ? path.resolve(opts.dbPath) : path.join(this.stateDir, 'usage-index.sqlite');
    this.homeDir = opts.homeDir ?? os.homedir();
    this.env = opts.env ?? process.env;
    this.platform = opts.platform ?? process.platform;
    this.now = opts.now ?? Date.now;
    this.localTz = normalizeTimeZone(opts.localTz ?? null);
    this.settings = opts.settings ?? null;
    this.db = this.openDatabase(this.dbPath);
    this.ready = this.getMetaInt('last_full_scan_at', 0) > 0;
  }

  private openDatabase(filePath: string): DatabaseSync {
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(filePath);
      initSchema(db);
      return db;
    } catch (e) {
      try { db?.close(); } catch { /* ignore */ }
      const msg = (e as Error).message || String(e);
      if (CORRUPT_SQLITE_RE.test(msg)) {
        this.quarantineDatabase(filePath);
        const fresh = new DatabaseSync(filePath);
        initSchema(fresh);
        return fresh;
      }
      throw e;
    }
  }

  private quarantineDatabase(filePath: string): void {
    const suffix = `.corrupt-${this.now()}`;
    for (const ext of ['', '-wal', '-shm']) {
      const src = `${filePath}${ext}`;
      if (fs.existsSync(src)) {
        try {
          fs.renameSync(src, `${src}${suffix}`);
        } catch {
          try { fs.rmSync(src, { force: true }); } catch { /* ignore */ }
        }
      }
    }
  }

  private runSafely<T>(fn: () => T): T {
    try {
      return fn();
    } catch (e) {
      const msg = (e as Error).message || String(e);
      if (CORRUPT_SQLITE_RE.test(msg)) {
        try { this.db.close(); } catch { /* ignore */ }
        this.quarantineDatabase(this.dbPath);
        this.db = this.openDatabase(this.dbPath);
        this.heatmapCache.clear();
        return fn();
      }
      throw e;
    }
  }

  private getMeta(key: string, fallback = ''): string {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value?: string } | undefined;
    return row?.value ?? fallback;
  }

  private getMetaInt(key: string, fallback = 0): number {
    const n = Number(this.getMeta(key, String(fallback)));
    return Number.isFinite(n) ? n : fallback;
  }

  private setMeta(key: string, value: string): void {
    this.db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, value);
  }

  private bumpIndexVersion(): number {
    const next = this.getMetaInt('index_version', 1) + 1;
    this.setMeta('index_version', String(next));
    this.heatmapCache.clear();
    return next;
  }

  private loadPricingOverrides(): Record<string, ModelPrice> | undefined {
    const overridePath = path.join(this.stateDir, 'pricing-overrides.json');
    try {
      const st = fs.statSync(overridePath);
      const mt = Math.trunc(st.mtimeMs);
      if (mt === this.pricingOverridesMtime) return this.pricingOverrides;
      const raw = JSON.parse(fs.readFileSync(overridePath, 'utf8'));
      if (isObj(raw)) {
        const clean: Record<string, ModelPrice> = Object.create(null);
        for (const [k, v] of Object.entries(raw)) {
          if (isObj(v)) {
            const input = Number(v.input);
            const output = Number(v.output);
            const cacheRead = Number(v.cacheRead ?? 0);
            const cacheWrite = Number(v.cacheWrite ?? 0);
            if ([input, output, cacheRead, cacheWrite].every((x) => Number.isFinite(x) && x >= 0)) {
              clean[k.toLowerCase()] = { input, output, cacheRead, cacheWrite };
            }
          }
        }
        this.pricingOverrides = clean;
        this.pricingOverridesMtime = mt;
        return clean;
      }
    } catch {
      this.pricingOverrides = undefined;
      this.pricingOverridesMtime = -1;
    }
    return undefined;
  }

  updateSettings(settings: Settings | null): void {
    this.settings = settings;
  }

  // ---- Shoal ownership lookup builder & epoch+generation matched sync ----

  private buildShoalLookup(snapshot: ShoalOwnershipSnapshot | null) {
    const windowsByFile = new Map<string, OwnerWindow[]>();
    const windowsByCodexThread = new Map<string, OwnerWindow[]>();
    const shoalKeySet = new Set<string>();
    const agyConvRanges = new Map<string, [number, number][]>();
    const shoalCodexThreads = new Set<string>();

    if (!snapshot) {
      return { windowsByFile, windowsByCodexThread, shoalKeySet, agyConvRanges, shoalCodexThreads, snapshot: null };
    }

    for (const k of snapshot.shoalKeys) shoalKeySet.add(k);
    for (const [cid, ranges] of Object.entries(snapshot.agyConvRanges)) {
      agyConvRanges.set(cid, ranges);
    }
    for (const tid of snapshot.codexThreadIds) shoalCodexThreads.add(tid.toLowerCase());

    for (const s of Object.values(snapshot.sessions)) {
      const w: OwnerWindow = {
        id: s.id,
        agent: s.agent,
        taskId: s.taskId,
        start: s.start,
        end: s.end,
        models: s.models,
      };
      for (const f of s.files) {
        const key = canonicalPathKey(f, this.platform);
        const list = windowsByFile.get(key) ?? [];
        list.push(w);
        windowsByFile.set(key, list);

        if (s.agent === 'codex') {
          const tid = extractCodexThreadId(f);
          if (tid) {
            shoalCodexThreads.add(tid);
            const tlist = windowsByCodexThread.get(tid) ?? [];
            tlist.push(w);
            windowsByCodexThread.set(tid, tlist);
          }
        }
      }
    }

    return { windowsByFile, windowsByCodexThread, shoalKeySet, agyConvRanges, shoalCodexThreads, snapshot };
  }

  private getWindowsForFile(
    lookup: ReturnType<MachineUsageEngine['buildShoalLookup']>,
    filePath: string,
    agent: string,
    threadId?: string,
  ): OwnerWindow[] | null {
    const byPath = lookup.windowsByFile.get(canonicalPathKey(filePath, this.platform));
    if (agent === 'codex') {
      const tid = threadId ?? extractCodexThreadId(filePath) ?? undefined;
      const byTid = tid ? lookup.windowsByCodexThread.get(tid) : undefined;
      if (byPath && byTid) return [...byPath, ...byTid];
      return byTid ?? byPath ?? null;
    }
    return byPath ?? null;
  }

  private isKeyCountedByShoal(
    lookup: ReturnType<MachineUsageEngine['buildShoalLookup']>,
    dedupeKey: string | undefined,
    filePath: string,
    agyStep?: number,
  ): boolean {
    if (dedupeKey && lookup.shoalKeySet.has(dedupeKey)) return true;
    if (agyStep !== undefined) {
      const cid = extractAgyConvId(filePath);
      if (hasStepInRanges(lookup.agyConvRanges.get(cid), agyStep)) return true;
    }
    return false;
  }

  /**
   * Synchronizes Worker SQLite ledger to match `(snapshot.shoalEpoch, snapshot.shoalGen)`:
   * - Immune to process restarts (epoch change always triggers synchronization even if gen reset).
   * - Retracts any External/shoal_backfill events now confirmed counted by usage.ts (by exact dedupeKey or exact AGY step_index).
   * - Registers all Shoal Codex thread IDs in covered_threads.
   */
  private isNewerOrEqualSnapshot(candidate: ShoalOwnershipSnapshot, current: ShoalOwnershipSnapshot | null): boolean {
    if (!current) return true;
    if (candidate.shoalEpoch !== current.shoalEpoch) return true;
    return candidate.shoalGen >= current.shoalGen;
  }

  syncShoalSnapshot(snapshot: ShoalOwnershipSnapshot, force = false): void {
    if (this.isNewerOrEqualSnapshot(snapshot, this.lastShoalSnapshot)) {
      this.lastShoalSnapshot = snapshot;
    }
    const syncedEpoch = this.getMeta('synced_shoal_epoch', '');
    const syncedGen = this.getMetaInt('synced_shoal_gen', 0);
    const sameEpoch = Boolean(syncedEpoch) && syncedEpoch === snapshot.shoalEpoch;
    if (!force && sameEpoch && snapshot.shoalGen <= syncedGen && syncedGen > 0) {
      // NEVER regress committedShoalSnapshot to an older generation than already synced in SQLite!
      if (snapshot.shoalGen === syncedGen && this.isNewerOrEqualSnapshot(snapshot, this.committedShoalSnapshot)) {
        this.committedShoalSnapshot = snapshot;
      }
      return;
    }

    this.runSafely(() => {
      const lookup = this.buildShoalLookup(snapshot);
      let mutated = false;

      this.db.exec('BEGIN IMMEDIATE');
      try {
        // 1. Register vanished Shoal Codex threads into covered_threads WITHOUT overwriting scanner-verified 'partial' rows!
        const upsertCov = this.db.prepare(`
          INSERT OR IGNORE INTO covered_threads (thread_id, account, covered_tokens, coverage_kind)
          VALUES (?, 'default', 0, 'complete')
        `);
        for (const tid of lookup.shoalCodexThreads) {
          upsertCov.run(tid.toLowerCase());
        }

        // 2. Retract any ledger entries whose dedupeKey is now confirmed counted in usage.ts
        const findLedger = this.db.prepare('SELECT event_id, file_id, scope FROM request_ledger WHERE key_hash = ?');
        const retractEventIds = new Set<number>();
        for (const k of lookup.shoalKeySet) {
          const h = hashKey16(k);
          const hit = findLedger.get(h) as { event_id: number; file_id: number; scope: string } | undefined;
          if (hit && hit.scope !== 'shoal_claimed') {
            retractEventIds.add(hit.event_id);
          }
        }

        // 3. AGY compacted ranges: retract strictly by exact step membership (aligned with isKeyCountedByShoal).
        // Supports BOTH v2 rows (agy_step INTEGER) AND v1-upgraded legacy rows (agy_step IS NULL, no step-count cap)!
        if (lookup.agyConvRanges.size > 0) {
          const agyFiles = this.db.prepare("SELECT file_id, file_path FROM scanned_files WHERE source_agent = 'agy'").all() as Array<{ file_id: number; file_path: string }>;
          for (const af of agyFiles) {
            const cid = extractAgyConvId(af.file_path);
            const ranges = lookup.agyConvRanges.get(cid);
            if (!ranges?.length) continue;
            const evs = this.db.prepare(
              "SELECT id, agy_step, dedupe_hash FROM request_events WHERE file_id = ? AND scope IN ('external', 'shoal_backfill')",
            ).all(af.file_id) as Array<{ id: number; agy_step: number | null; dedupe_hash: Uint8Array | null }>;
            let rangeHashes: Set<string> | null = null;
            let fileStepByHash: Map<string, number> | null = null;
            const totalRangeSpan = ranges.reduce((acc, [lo, hi]) => acc + Math.max(0, hi - lo + 1), 0);
            for (const ev of evs) {
              if (ev.agy_step !== null) {
                if (hasStepInRanges(ranges, ev.agy_step)) retractEventIds.add(ev.id);
              } else if (ev.dedupe_hash) {
                const hex = Buffer.from(ev.dedupe_hash).toString('hex');
                if (totalRangeSpan <= 50_000) {
                  if (!rangeHashes) {
                    rangeHashes = new Set<string>();
                    for (const [lo, hi] of ranges) {
                      for (let s = lo; s <= hi; s++) {
                        rangeHashes.add(Buffer.from(hashKey16(`a:${cid}:${s}`)).toString('hex'));
                      }
                    }
                  }
                  if (rangeHashes.has(hex)) retractEventIds.add(ev.id);
                } else {
                  // Unbounded fallback for extreme step ranges (>50,000): derive exact hash->step directly from on-disk file!
                  if (!fileStepByHash) {
                    fileStepByHash = new Map<string, number>();
                    const st: ParserFileState = {};
                    streamPlainLinesSync(af.file_path, 0, (line) => {
                      if (!isRelevantUsageLine(line, 'core')) return;
                      let v: unknown;
                      try { v = JSON.parse(line); } catch { return; }
                      if (!isObj(v)) return;
                      const parsed = parseCoreUsageLine(v, st, af.file_path, 'agy');
                      if (parsed?.dedupeKey && parsed.agyStep !== undefined) {
                        fileStepByHash!.set(Buffer.from(hashKey16(parsed.dedupeKey)).toString('hex'), parsed.agyStep);
                      }
                    });
                  }
                  const step = fileStepByHash.get(hex);
                  if (step !== undefined && hasStepInRanges(ranges, step)) retractEventIds.add(ev.id);
                }
              }
            }
          }
        }

        for (const evId of retractEventIds) {
          if (this.retractSingleEventInTx(evId)) mutated = true;
        }

        this.setMeta('synced_shoal_epoch', snapshot.shoalEpoch);
        this.setMeta('synced_shoal_gen', String(snapshot.shoalGen));
        if (mutated) this.bumpIndexVersion();
        this.db.exec('COMMIT');
        this.committedShoalSnapshot = snapshot;
      } catch (e) {
        try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw e;
      }
    });
  }

  /**
   * Returns a Shoal snapshot strictly same-generation consistent with the current SQLite ledger.
   * During an active scan, `scope='all'` reads MUST use `committedShoalSnapshot` so newly claimed Shoal
   * events not yet retracted from SQLite are NEVER double-counted mid-scan!
   */
  private resolveConsistentSnapshot(
    scope: UsageScope,
    snapshot: ShoalOwnershipSnapshot | null,
  ): ShoalOwnershipSnapshot | null {
    if (snapshot) {
      if (this.isNewerOrEqualSnapshot(snapshot, this.lastShoalSnapshot)) {
        this.lastShoalSnapshot = snapshot;
      }
      if (!this.scanning) this.syncShoalSnapshot(snapshot);
    }
    if (scope === 'shoal') return snapshot ?? this.lastShoalSnapshot;
    if (this.scanning) return this.committedShoalSnapshot;
    return this.committedShoalSnapshot ?? snapshot;
  }

  private retractSingleEventInTx(eventId: number, markLedgerAsClaimed = true): boolean {
    const row = this.db.prepare(`
      SELECT id, file_id, dedupe_hash, scope, completeness, COALESCE(calendar_day, '') AS calendar_day,
             slot_ms, agent, account, model, project_key, project_label, session_id,
             input, output, cache_read, cache_write, reasoning, unallocated, requests
      FROM request_events WHERE id = ?
    `).get(eventId) as Record<string, unknown> | undefined;
    if (!row) return false;

    this.applySlotDeltaInTx({
      slotMs: Number(row.slot_ms),
      scope: String(row.scope),
      completeness: String(row.completeness),
      calendarDay: String(row.calendar_day),
      agent: String(row.agent),
      account: String(row.account),
      model: String(row.model),
      projectKey: String(row.project_key),
      projectLabel: String(row.project_label),
      input: -Number(row.input),
      output: -Number(row.output),
      cacheRead: -Number(row.cache_read),
      cacheWrite: -Number(row.cache_write),
      reasoning: -Number(row.reasoning),
      unallocated: -Number(row.unallocated),
      requests: -Number(row.requests),
    });

    this.db.prepare('DELETE FROM request_events WHERE id = ?').run(eventId);
    if (row.dedupe_hash) {
      if (markLedgerAsClaimed) {
        this.db.prepare("UPDATE request_ledger SET scope = 'shoal_claimed', event_id = 0 WHERE key_hash = ?").run(row.dedupe_hash as Uint8Array);
      } else {
        this.db.prepare('DELETE FROM request_ledger WHERE key_hash = ?').run(row.dedupe_hash as Uint8Array);
      }
    }

    const remain = this.db.prepare(
      'SELECT 1 FROM request_events WHERE slot_ms = ? AND session_id = ? AND scope = ? LIMIT 1',
    ).get(Number(row.slot_ms), String(row.session_id), String(row.scope));
    if (!remain) {
      this.db.prepare(
        'DELETE FROM session_activity WHERE slot_ms = ? AND session_id = ? AND scope = ?',
      ).run(Number(row.slot_ms), String(row.session_id), String(row.scope));
    }
    return true;
  }

  private applySlotDeltaInTx(d: {
    slotMs: number;
    scope: string;
    completeness: string;
    calendarDay: string;
    agent: string;
    account: string;
    model: string;
    projectKey: string;
    projectLabel: string;
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    reasoning: number;
    unallocated: number;
    requests: number;
  }): void {
    const hasNegative =
      d.input < 0 || d.output < 0 || d.cacheRead < 0 || d.cacheWrite < 0 ||
      d.reasoning < 0 || d.unallocated < 0 || d.requests < 0;

    if (hasNegative) {
      this.db.prepare(`
        UPDATE usage_slots
        SET input = MAX(0, input + ?),
            output = MAX(0, output + ?),
            cache_read = MAX(0, cache_read + ?),
            cache_write = MAX(0, cache_write + ?),
            reasoning = MAX(0, reasoning + ?),
            unallocated = MAX(0, unallocated + ?),
            requests = MAX(0, requests + ?)
        WHERE slot_ms = ? AND scope = ? AND completeness = ? AND calendar_day = ?
          AND agent = ? AND account = ? AND model = ? AND project_key = ?
      `).run(
        d.input, d.output, d.cacheRead, d.cacheWrite, d.reasoning, d.unallocated, d.requests,
        d.slotMs, d.scope, d.completeness, d.calendarDay, d.agent, d.account, d.model, d.projectKey,
      );
      this.db.prepare(`
        DELETE FROM usage_slots
        WHERE slot_ms = ? AND scope = ? AND completeness = ? AND calendar_day = ?
          AND agent = ? AND account = ? AND model = ? AND project_key = ?
          AND (input + output + cache_read + cache_write + unallocated) = 0 AND requests = 0
      `).run(d.slotMs, d.scope, d.completeness, d.calendarDay, d.agent, d.account, d.model, d.projectKey);
      return;
    }

    this.db.prepare(`
      INSERT INTO usage_slots (
        slot_ms, scope, completeness, calendar_day, agent, account, model, project_key, project_label,
        input, output, cache_read, cache_write, reasoning, unallocated, requests
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(slot_ms, scope, completeness, calendar_day, agent, account, model, project_key)
      DO UPDATE SET
        project_label = CASE WHEN excluded.project_label != '' THEN excluded.project_label ELSE usage_slots.project_label END,
        input = usage_slots.input + excluded.input,
        output = usage_slots.output + excluded.output,
        cache_read = usage_slots.cache_read + excluded.cache_read,
        cache_write = usage_slots.cache_write + excluded.cache_write,
        reasoning = usage_slots.reasoning + excluded.reasoning,
        unallocated = usage_slots.unallocated + excluded.unallocated,
        requests = usage_slots.requests + excluded.requests
    `).run(
      d.slotMs, d.scope, d.completeness, d.calendarDay, d.agent, d.account, d.model, d.projectKey, d.projectLabel,
      d.input, d.output, d.cacheRead, d.cacheWrite, d.reasoning, d.unallocated, d.requests,
    );
  }

  // ---- Discovery of all 8 native CLI sources (strictly read-only!) ----

  private discoverAllFiles(): { files: DiscoveredFile[]; codexHomes: Array<{ account: string; root: string }>; claudeConfigDir: string; sourcesDetected: string[] } {
    const files: DiscoveredFile[] = [];
    const seenRealFiles = new Set<string>();
    const sourcesDetected = new Set<string>();

    const pushFile = (f: DiscoveredFile) => {
      const rk = realpathKey(f.filePath, this.platform);
      if (seenRealFiles.has(rk)) return;
      seenRealFiles.add(rk);
      files.push(f);
      sourcesDetected.add(f.sourceAgent);
    };

    // 1. Claude Code ($CLAUDE_CONFIG_DIR/projects/**/*.jsonl)
    const claudeConfigDir = normPath(this.env.CLAUDE_CONFIG_DIR || path.join(this.homeDir, '.claude'));
    for (const f of walkDirSafe(path.join(claudeConfigDir, 'projects'), (_fp, n) => n.endsWith('.jsonl'))) {
      pushFile({
        canonicalId: `claude:${canonicalPathKey(f.path, this.platform)}`,
        filePath: f.path,
        sourceAgent: 'claude',
        account: 'default',
        format: 'claude',
        mtimeMs: f.mtimeMs,
        size: f.size,
      });
    }

    // 2. Codex (default + ALL custom CODEX_HOME, BOTH sessions/** and archived_sessions/**, BOTH .jsonl and .jsonl.zst!)
    const codexHomes = discoverCodexHomes(this.settings, this.env, this.homeDir, this.platform);
    for (const ch of codexHomes) {
      const byThread = new Map<string, DiscoveredFile>();
      const dirs = [path.join(ch.root, 'sessions'), path.join(ch.root, 'archived_sessions')];
      for (const dir of dirs) {
        for (const f of walkDirSafe(dir, (_fp, n) => n.startsWith('rollout-') && (n.endsWith('.jsonl') || n.endsWith('.jsonl.zst')))) {
          const isZst = f.path.toLowerCase().endsWith('.zst');
          const tid = extractCodexThreadId(f.path) ?? canonicalPathKey(f.path, this.platform);
          const item: DiscoveredFile = {
            canonicalId: `codex:${ch.account}:${tid}`,
            filePath: f.path,
            sourceAgent: 'codex',
            account: ch.account,
            format: isZst ? 'codex_zst' : 'codex_jsonl',
            mtimeMs: f.mtimeMs,
            size: f.size,
            threadId: extractCodexThreadId(f.path) ?? undefined,
          };
          const prev = byThread.get(tid);
          if (!prev || (!isZst && prev.format === 'codex_zst') || f.mtimeMs > prev.mtimeMs) {
            byThread.set(tid, item);
          }
        }
      }
      for (const item of byThread.values()) pushFile(item);
    }

    // 3. Antigravity CLI (agy)
    const agyConfigDir = normPath(this.env.AGY_CONFIG_DIR || path.join(this.homeDir, '.gemini', 'antigravity-cli'));
    for (const f of walkDirSafe(path.join(agyConfigDir, 'brain'), (_fp, n) => n === 'transcript_full.jsonl')) {
      const cid = extractAgyConvId(f.path);
      pushFile({
        canonicalId: `agy:${cid}`,
        filePath: f.path,
        sourceAgent: 'agy',
        account: 'default',
        format: 'agy',
        mtimeMs: f.mtimeMs,
        size: f.size,
      });
    }

    // 4. Pi CLI
    const piDir = normPath(this.env.PI_CODING_AGENT_DIR || path.join(this.homeDir, '.pi', 'agent'));
    for (const f of walkDirSafe(path.join(piDir, 'sessions'), (_fp, n) => n.endsWith('.jsonl'))) {
      pushFile({
        canonicalId: `pi:${canonicalPathKey(f.path, this.platform)}`,
        filePath: f.path,
        sourceAgent: 'pi',
        account: 'default',
        format: 'pi',
        mtimeMs: f.mtimeMs,
        size: f.size,
      });
    }

    // 5. Kimi Code
    const kimiRoot = normPath(this.env.KIMI_CONFIG_DIR || path.join(this.homeDir, '.kimi-code'));
    for (const f of walkDirSafe(path.join(kimiRoot, 'sessions'), (_fp, n) => n === 'wire.jsonl')) {
      const agentDir = path.dirname(f.path);
      const agentsParent = path.dirname(agentDir);
      const sessionDir = path.basename(agentsParent) === 'agents' ? path.dirname(agentsParent) : agentsParent;
      const sessKey = `${path.basename(sessionDir)}:${path.basename(agentDir)}`;
      pushFile({
        canonicalId: `kimi:${sessKey}`,
        filePath: f.path,
        sourceAgent: 'kimi',
        account: 'default',
        format: 'kimi',
        mtimeMs: f.mtimeMs,
        size: f.size,
        sessionDir,
        sessionKey: sessKey,
      });
    }

    // 6. Gemini CLI
    const geminiTmp = normPath(path.join(this.homeDir, '.gemini', 'tmp'));
    for (const f of walkDirSafe(geminiTmp, (_fp, n) => n.startsWith('session-') && n.endsWith('.json'))) {
      pushFile({
        canonicalId: `gemini:${canonicalPathKey(f.path, this.platform)}`,
        filePath: f.path,
        sourceAgent: 'gemini',
        account: 'default',
        format: 'gemini',
        mtimeMs: f.mtimeMs,
        size: f.size,
      });
    }

    // 7. Factory Droid
    const factoryDir = normPath(path.join(this.homeDir, '.factory', 'sessions'));
    for (const f of walkDirSafe(factoryDir, (_fp, n) => n.endsWith('.settings.json'))) {
      const sid = path.basename(f.path, '.settings.json');
      pushFile({
        canonicalId: `droid:${sid}`,
        filePath: f.path,
        sourceAgent: 'droid',
        account: 'default',
        format: 'droid',
        mtimeMs: f.mtimeMs,
        size: f.size,
      });
    }

    // 8. DeepSeek Harness
    const dshDir = normPath(path.join(this.homeDir, '.dsh', 'sessions'));
    for (const f of walkDirSafe(dshDir, (_fp, n) => n.endsWith('.jsonl.zstd') || n.endsWith('.jsonl.zst'))) {
      const sid = path.basename(path.dirname(f.path)) || path.basename(f.path);
      pushFile({
        canonicalId: `dsh:${sid}`,
        filePath: f.path,
        sourceAgent: 'dsh',
        account: 'default',
        format: 'dsh',
        mtimeMs: f.mtimeMs,
        size: f.size,
      });
    }

    return { files, codexHomes, claudeConfigDir, sourcesDetected: [...sourcesDetected].sort() };
  }

  // ---- Main incremental & full scan ----

  async scan(opts: {
    mode?: 'incremental' | 'full';
    snapshot?: ShoalOwnershipSnapshot | null;
    settings?: Settings | null;
    skipT3?: boolean;
  } = {}): Promise<UsageIndexingStatus> {
    if (this.closed) return this.status();
    if (opts.settings !== undefined) this.settings = opts.settings;
    if (opts.snapshot) this.syncShoalSnapshot(opts.snapshot);
    else if (this.lastShoalSnapshot) this.syncShoalSnapshot(this.lastShoalSnapshot);

    const mode = opts.mode ?? (this.ready ? 'incremental' : 'full');
    this.scanning = true;
    this.lastError = undefined;
    this.failedCanonicalIds.clear();
    this.corruptedCanonicalIds.clear();

    try {
      const discovery = this.discoverAllFiles();
      this.lastDiscoveryMeta = { claudeConfigDir: discovery.claudeConfigDir, codexHomes: discovery.codexHomes };
      this.runSafely(() => this.setMeta('sources_detected', JSON.stringify(discovery.sourcesDetected)));
      let lookupSnapKey = this.lastShoalSnapshot ? `${this.lastShoalSnapshot.shoalEpoch}:${this.lastShoalSnapshot.shoalGen}` : '';
      let lookup = this.buildShoalLookup(this.lastShoalSnapshot);
      const localTzHelper = new TimeZoneHelper(this.localTz);

      const kimiRoot = normPath(this.env.KIMI_CONFIG_DIR || path.join(this.homeDir, '.kimi-code'));
      const kimiWsMap = discovery.sourcesDetected.includes('kimi') ? loadKimiWorkspacesMap(kimiRoot) : new Map();

      const existingRows = new Map<string, ScannedFileRow>();
      for (const r of this.db.prepare('SELECT * FROM scanned_files').all() as unknown as ScannedFileRow[]) {
        existingRows.set(r.canonical_id, r);
      }

      const cutoff = this.now() - FAST_SCAN_WINDOW_MS;
      const toProcess: DiscoveredFile[] = [];
      const seenCanonicalIds = new Set<string>();

      for (const f of discovery.files) {
        seenCanonicalIds.add(f.canonicalId);
        const prev = existingRows.get(f.canonicalId);
        if (prev) {
          if (prev.mtime_ms === f.mtimeMs && prev.size === f.size && prev.archived === 0 && prev.file_path === f.filePath) {
            continue;
          }
          if (mode === 'incremental' && f.mtimeMs < cutoff && prev.archived === 0) {
            continue;
          }
        }
        toProcess.push(f);
      }

      const vanishedIds: number[] = [];
      if (mode === 'full') {
        for (const [cid, row] of existingRows) {
          if (!seenCanonicalIds.has(cid) && row.archived === 0) {
            vanishedIds.push(row.file_id);
          }
        }
      }

      this.totalFilesCount = discovery.files.length;
      this.scannedFilesCount = discovery.files.length - toProcess.length;

      let anyMutated = false;
      for (let i = 0; i < toProcess.length; i += COMMIT_BATCH_FILES) {
        if (this.closed) break;
        const batch = toProcess.slice(i, i + COMMIT_BATCH_FILES);
        const parsedBatch = await Promise.all(
          batch.map((f) => this.parseDiscoveredFile(f, existingRows.get(f.canonicalId), kimiWsMap)),
        );

        // Refresh Shoal lookup & commit sync if a newer snapshot arrived between batches (keeps mid-scan reads same-gen!)
        const curSnapKey = this.lastShoalSnapshot ? `${this.lastShoalSnapshot.shoalEpoch}:${this.lastShoalSnapshot.shoalGen}` : '';
        if (curSnapKey !== lookupSnapKey && this.lastShoalSnapshot) {
          this.syncShoalSnapshot(this.lastShoalSnapshot);
          lookupSnapKey = curSnapKey;
          lookup = this.buildShoalLookup(this.lastShoalSnapshot);
        }

        this.runSafely(() => {
          this.db.exec('BEGIN IMMEDIATE');
          try {
            for (let b = 0; b < batch.length; b++) {
              const item = parsedBatch[b];
              if (!item) {
                this.failedCanonicalIds.add(batch[b].canonicalId);
                continue;
              }
              if (item.hadCorruption) this.corruptedCanonicalIds.add(batch[b].canonicalId);
              if (this.commitParsedFileInTx(item, lookup, localTzHelper)) anyMutated = true;
              this.scannedFilesCount++;
            }
            this.db.exec('COMMIT');
          } catch (e) {
            try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
            throw e;
          }
        });
        await new Promise<void>((r) => setImmediate(r));
      }

      if (vanishedIds.length > 0) {
        this.runSafely(() => {
          this.db.exec('BEGIN IMMEDIATE');
          try {
            const stmt = this.db.prepare('UPDATE scanned_files SET archived = 1 WHERE file_id = ?');
            for (const fid of vanishedIds) stmt.run(fid);
            this.db.exec('COMMIT');
          } catch (e) {
            try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
            throw e;
          }
        });
      }

      // Final forced Shoal sync so any events committed during scan are guaranteed retracted for latest Shoal epoch+gen!
      if (this.lastShoalSnapshot) {
        this.syncShoalSnapshot(this.lastShoalSnapshot, true);
      }

      // T3 Historical Partial Backfill (deferred when rescan() plans to rescue failed files before final T3 pass)
      if (!opts.skipT3 && (mode === 'full' || anyMutated || !this.ready)) {
        const t3Changed = this.reconcileT3Sources(discovery.claudeConfigDir, discovery.codexHomes);
        if (t3Changed) anyMutated = true;
      }

      this.runSafely(() => {
        this.db.exec('BEGIN IMMEDIATE');
        try {
          this.setMeta('sources_detected', JSON.stringify(discovery.sourcesDetected));
          if (mode === 'full' || !this.ready) {
            this.setMeta('last_full_scan_at', String(this.now()));
          }
          if (anyMutated) this.bumpIndexVersion();
          this.db.exec('COMMIT');
        } catch (e) {
          try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
          throw e;
        }
      });

      this.ready = true;
    } catch (e) {
      this.lastError = (e as Error).message || String(e);
    } finally {
      this.scanning = false;
    }
    return this.status();
  }

  private async parseDiscoveredFile(
    f: DiscoveredFile,
    prev: ScannedFileRow | undefined,
    kimiWsMap: ReadonlyMap<string, { root: string; name: string }>,
  ): Promise<{
    file: DiscoveredFile;
    prev: ScannedFileRow | undefined;
    nextOffset: number;
    complete: boolean;
    state: ParserFileState;
    events: ParsedUsageEvent[];
    isFullFileRead: boolean;
    totalParsedTokens: number;
    hadCorruption: boolean;
  } | null> {
    const pathChanged = prev ? prev.file_path !== f.filePath : false;
    // Kimi wire.jsonl files are re-read from offset 0 ONLY when mtime/size changed so content+timestamp fingerprint occurrence counts stay 100% consistent across batches!
    const isCompressedOrWhole =
      f.format === 'codex_zst' || f.format === 'dsh' || f.format === 'gemini' || f.format === 'droid' || f.format === 'kimi';
    const startOffset =
      !prev || isCompressedOrWhole || pathChanged || f.size < prev.byte_offset
        ? 0
        : prev.byte_offset;

    const state: ParserFileState = {
      model: startOffset > 0 ? (prev?.last_model || undefined) : undefined,
      records: startOffset > 0 ? Boolean(prev?.records) : false,
      lastTotal: startOffset > 0 ? (prev?.last_total ?? 0) : 0,
      legacySeq: startOffset > 0 ? (prev?.legacy_seq ?? 0) : 0,
      threadId: f.threadId,
      cwd: prev?.cwd || undefined,
      title: prev?.title || undefined,
      sessionId: prev?.session_id || f.sessionKey || f.threadId || undefined,
    };

    const events: ParsedUsageEvent[] = [];
    let nextOffset = startOffset;
    let complete = true;
    let totalParsedTokens = 0;
    let parseErrors = 0;
    let malformedLines = 0;

    try {
      if (f.format === 'gemini') {
        const parsed = parseGeminiSessionFile(f.filePath);
        if (!parsed) return null;
        state.sessionId = parsed.sessionId;
        if (parsed.title) state.title = parsed.title;
        if (parsed.cwd) state.cwd = parsed.cwd;
        for (const ev of parsed.events) {
          events.push(ev);
          totalParsedTokens += usageTotal(ev.c);
        }
        nextOffset = f.size;
      } else if (f.format === 'droid') {
        const parsed = parseFactorySettingsFile(f.filePath);
        if (!parsed) return null;
        state.sessionId = parsed.sessionId;
        state.title = parsed.title;
        if (parsed.cwd) state.cwd = parsed.cwd;
        events.push(parsed.event);
        totalParsedTokens += usageTotal(parsed.event.c);
        nextOffset = f.size;
      } else if (f.format === 'dsh') {
        const sid = path.basename(path.dirname(f.filePath)) || path.basename(f.filePath);
        state.sessionId = sid;
        let lineIdx = 0;
        await streamZstdLines(f.filePath, (line) => {
          lineIdx++;
          const trimmed = line.trim();
          if (!trimmed) return;
          if (!trimmed.startsWith('{')) { malformedLines++; return; }
          if (!isRelevantUsageLine(line, 'dsh')) return;
          let v: unknown;
          try { v = JSON.parse(line); } catch { parseErrors++; return; }
          if (!isObj(v)) return;
          const ev = parseDshLine(v, state, sid, lineIdx);
          if (ev) {
            events.push(ev);
            totalParsedTokens += usageTotal(ev.c);
          }
        });
        nextOffset = f.size;
      } else if (f.format === 'codex_zst') {
        await streamZstdLines(f.filePath, (line) => {
          const trimmed = line.trim();
          if (!trimmed) return;
          if (!trimmed.startsWith('{')) { malformedLines++; return; }
          if (!isRelevantUsageLine(line, 'core')) return;
          let v: unknown;
          try { v = JSON.parse(line); } catch { parseErrors++; return; }
          if (!isObj(v)) return;
          const ev = parseCoreUsageLine(v, state, f.filePath, 'codex');
          if (ev && Number.isFinite(ev.t) && usageTotal(ev.c) > 0) {
            events.push(ev);
            totalParsedTokens += usageTotal(ev.c);
          }
        });
        nextOffset = f.size;
      } else if (f.format === 'kimi') {
        if (f.sessionDir && (!state.cwd || !state.title)) {
          const meta = readKimiSessionMeta(f.sessionDir, kimiWsMap);
          if (meta.cwd && !state.cwd) state.cwd = meta.cwd;
          if (meta.title && !state.title) state.title = meta.title;
        }
        const sessKey = f.sessionKey || path.basename(path.dirname(f.filePath));
        state.sessionId = sessKey;
        let lineIdx = startOffset > 0 ? (prev?.legacy_seq ?? 0) : 0;
        const fpCounts = new Map<string, number>();
        const res = streamPlainLinesSync(f.filePath, startOffset, (line) => {
          lineIdx++;
          const trimmed = line.trim();
          if (!trimmed) return;
          if (!trimmed.startsWith('{')) { malformedLines++; return; }
          if (!isRelevantUsageLine(line, 'kimi')) return;
          let v: unknown;
          try { v = JSON.parse(line); } catch { parseErrors++; return; }
          if (!isObj(v)) return;
          const ev = parseKimiWireLine(v, sessKey, lineIdx, fpCounts);
          if (ev) {
            events.push(ev);
            totalParsedTokens += usageTotal(ev.c);
          }
        });
        if (!res) return null;
        state.legacySeq = lineIdx;
        nextOffset = res.nextOffset;
        complete = res.complete;
      } else {
        const hintAgent: AgentKind = f.sourceAgent;
        const res = streamPlainLinesSync(f.filePath, startOffset, (line) => {
          const trimmed = line.trim();
          if (!trimmed) return;
          if (!trimmed.startsWith('{')) { malformedLines++; return; }
          if (!isRelevantUsageLine(line, 'core')) return;
          let v: unknown;
          try { v = JSON.parse(line); } catch { parseErrors++; return; }
          if (!isObj(v)) return;
          const ev = parseCoreUsageLine(v, state, f.filePath, hintAgent);
          if (ev && Number.isFinite(ev.t) && usageTotal(ev.c) > 0) {
            events.push(ev);
            totalParsedTokens += usageTotal(ev.c);
          }
        });
        if (!res) return null;
        nextOffset = res.nextOffset;
        complete = res.complete;
      }
    } catch {
      return null;
    }

    // Corrupted JSONL detection: full-file read with corruption and 0 recovered events fails cleanly
    // so `verify` rescan rescues prior committed history instead of dropping it!
    const hadCorruption = parseErrors > 0 || malformedLines > 0;
    if (hadCorruption) {
      if (startOffset === 0 && events.length === 0) return null;
      complete = false;
    }

    if (!state.sessionId) {
      if (f.format === 'agy') state.sessionId = `agy:${extractAgyConvId(f.filePath)}`;
      else if (f.threadId) state.sessionId = `codex:${f.threadId}`;
      else state.sessionId = `${f.sourceAgent}:${path.basename(f.filePath, path.extname(f.filePath))}`;
    }

    return {
      file: f,
      prev,
      nextOffset,
      complete,
      state,
      events,
      isFullFileRead: startOffset === 0,
      totalParsedTokens,
      hadCorruption,
    };
  }

  /** Clears stale T3 synthetic rows for a specific (claude, day) or (codex, threadId) inside the same batch tx. */
  private clearStaleT3ForClaudeDayInTx(day: string): void {
    const staleRows = this.db.prepare(
      "SELECT id FROM request_events WHERE scope = 'partial_t3' AND agent = 'claude' AND calendar_day = ?",
    ).all(day) as Array<{ id: number }>;
    for (const r of staleRows) this.retractSingleEventInTx(r.id, false);
  }

  private clearStaleT3ForCodexThreadInTx(threadId: string): void {
    const sessId = `partial:codex:${threadId.toLowerCase()}`;
    const staleRows = this.db.prepare(
      "SELECT id FROM request_events WHERE scope = 'partial_t3' AND agent = 'codex' AND session_id = ?",
    ).all(sessId) as Array<{ id: number }>;
    for (const r of staleRows) this.retractSingleEventInTx(r.id, false);
  }

  private commitParsedFileInTx(
    parsed: NonNullable<Awaited<ReturnType<MachineUsageEngine['parseDiscoveredFile']>>>,
    lookup: ReturnType<MachineUsageEngine['buildShoalLookup']>,
    localTzHelper: TimeZoneHelper,
  ): boolean {
    const { file: f, prev, nextOffset, complete, state, events, isFullFileRead } = parsed;

    const cwd = state.cwd || '';
    const defaultProjectKey = cwd ? hashProjectKey(cwd) : `ext:${f.sourceAgent}`;
    const defaultProjectLabel = cwd ? safeProjectDisplayName(cwd) : (AGENT_LABEL[f.sourceAgent] ?? f.sourceAgent);
    const title = sanitizeUsageLabel(state.title || '', `${AGENT_LABEL[f.sourceAgent] ?? f.sourceAgent} 会话`);
    const sessionId = state.sessionId || f.canonicalId;

    let fileId: number;
    if (prev) {
      fileId = prev.file_id;
      this.db.prepare(`
        UPDATE scanned_files
        SET file_path = ?, mtime_ms = ?, size = ?, byte_offset = ?, records = ?,
            last_model = ?, last_total = ?, legacy_seq = ?, cwd = ?,
            project_key = ?, project_label = ?, session_id = ?, title = ?, archived = 0
        WHERE file_id = ?
      `).run(
        f.filePath, f.mtimeMs, f.size, nextOffset, state.records ? 1 : 0,
        state.model ?? '', state.lastTotal ?? 0, state.legacySeq ?? 0, cwd,
        defaultProjectKey, defaultProjectLabel, sessionId, title, fileId,
      );
    } else {
      const ins = this.db.prepare(`
        INSERT INTO scanned_files (
          canonical_id, file_path, source_agent, account, mtime_ms, size, byte_offset,
          records, last_model, last_total, legacy_seq, cwd, project_key, project_label, session_id, title, archived
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
      `).run(
        f.canonicalId, f.filePath, f.sourceAgent, f.account, f.mtimeMs, f.size, nextOffset,
        state.records ? 1 : 0, state.model ?? '', state.lastTotal ?? 0, state.legacySeq ?? 0,
        cwd, defaultProjectKey, defaultProjectLabel, sessionId, title,
      );
      fileId = Number(ins.lastInsertRowid);
    }

    const windows = this.getWindowsForFile(lookup, f.filePath, f.sourceAgent, state.threadId ?? f.threadId);
    let mutated = false;
    const touchedClaudeDays = new Set<string>();

    const findLedger = this.db.prepare(
      'SELECT event_id, file_id, scope, replace_mode, input, output, cache_read, cache_write, reasoning FROM request_ledger WHERE key_hash = ?',
    );
    const insertEvent = this.db.prepare(`
      INSERT INTO request_events (
        file_id, dedupe_hash, scope, completeness, granularity, calendar_day, ts_ms, slot_ms,
        agent, account, model, project_key, project_label, session_id, title,
        input, output, cache_read, cache_write, reasoning, unallocated, requests, agy_step, task_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertLedger = this.db.prepare(`
      INSERT OR REPLACE INTO request_ledger (
        key_hash, event_id, file_id, scope, replace_mode, input, output, cache_read, cache_write, reasoning
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertSessAct = this.db.prepare(`
      INSERT OR IGNORE INTO session_activity (slot_ms, session_id, agent, account, project_key, scope)
      VALUES (?, ?, ?, ?, ?, ?)
    `);

    let threadTotalTokens = 0;
    for (const ev of events) {
      if (!Number.isFinite(ev.t) || usageTotal(ev.c) <= 0) continue;
      threadTotalTokens += usageTotal(ev.c);

      const shoalOwner = windows ? findSessionOwner(windows, ev.t) : null;
      const countedByShoal = this.isKeyCountedByShoal(lookup, ev.dedupeKey, f.filePath, ev.agyStep);

      if (countedByShoal) {
        if (ev.dedupeKey) {
          const kh = hashKey16(ev.dedupeKey);
          const existing = findLedger.get(kh) as { event_id: number; scope: string } | undefined;
          if (existing && existing.scope !== 'shoal_claimed') {
            this.retractSingleEventInTx(existing.event_id, true);
            mutated = true;
          } else if (!existing) {
            insertLedger.run(kh, 0, fileId, 'shoal_claimed', ev.replaceMode ?? 'once', 0, 0, 0, 0, 0);
          }
        }
        continue;
      }

      const scope = shoalOwner ? 'shoal_backfill' : 'external';
      const snap = lookup.snapshot;
      const shoalTaskId = shoalOwner?.taskId ?? '';
      let projectKey = defaultProjectKey;
      let projectLabel = defaultProjectLabel;
      let eventTitle = title;
      if (shoalOwner && shoalTaskId && snap) {
        const liveT = snap.liveTaskMeta[shoalTaskId];
        const snapT = snap.tasks[shoalTaskId];
        const pid = liveT?.projectId ?? snapT?.projectId ?? '';
        if (pid) {
          projectKey = pid;
          projectLabel = snap.liveProjectNames[pid] ?? snap.projects[pid] ?? defaultProjectLabel;
        }
        eventTitle = liveT?.title ?? snapT?.title ?? title;
      }

      const completeness: UsageCompleteness = ev.completeness ?? 'exact';
      const granularity = ev.granularity ?? 'request';
      const calendarDay = ev.calendarDay ?? null;
      const slotMs = slotFloor(ev.t);
      const kh = ev.dedupeKey ? hashKey16(ev.dedupeKey) : null;

      if (kh) {
        const existing = findLedger.get(kh) as {
          event_id: number;
          file_id: number;
          scope: string;
          replace_mode: string;
          input: number;
          output: number;
          cache_read: number;
          cache_write: number;
          reasoning: number;
        } | undefined;

        if (existing) {
          if (existing.scope === 'shoal_claimed') continue;
          if (f.format === 'droid' && ev.replaceMode === 'replace' && existing.event_id > 0) {
            // Factory settings.json replace: atomically retract old event (date/model/requests may all change!) and insert fresh
            this.retractSingleEventInTx(existing.event_id, false);
            mutated = true;
            // fall through to insert new snapshot
          } else if (ev.replaceMode === 'replace' && existing.event_id > 0) {
            // Claude streaming snapshot monotonic replacement
            const nextIn = Math.max(existing.input, ev.c.input);
            const nextOut = Math.max(existing.output, ev.c.output);
            const nextCR = Math.max(existing.cache_read, ev.c.cacheRead);
            const nextCW = Math.max(existing.cache_write, ev.c.cacheWrite);
            const nextRe = Math.max(existing.reasoning, ev.c.reasoning);
            const dIn = nextIn - existing.input;
            const dOut = nextOut - existing.output;
            const dCR = nextCR - existing.cache_read;
            const dCW = nextCW - existing.cache_write;
            const dRe = nextRe - existing.reasoning;
            if (dIn !== 0 || dOut !== 0 || dCR !== 0 || dCW !== 0 || dRe !== 0) {
              const evRow = this.db.prepare(
                "SELECT slot_ms, scope, completeness, COALESCE(calendar_day, '') AS calendar_day, agent, account, model, project_key, project_label FROM request_events WHERE id = ?",
              ).get(existing.event_id) as Record<string, unknown> | undefined;
              if (evRow) {
                this.db.prepare(
                  'UPDATE request_events SET input = ?, output = ?, cache_read = ?, cache_write = ?, reasoning = ? WHERE id = ?',
                ).run(nextIn, nextOut, nextCR, nextCW, nextRe, existing.event_id);
                this.db.prepare(
                  'UPDATE request_ledger SET input = ?, output = ?, cache_read = ?, cache_write = ?, reasoning = ? WHERE key_hash = ?',
                ).run(nextIn, nextOut, nextCR, nextCW, nextRe, kh);
                this.applySlotDeltaInTx({
                  slotMs: Number(evRow.slot_ms),
                  scope: String(evRow.scope),
                  completeness: String(evRow.completeness),
                  calendarDay: String(evRow.calendar_day),
                  agent: String(evRow.agent),
                  account: String(evRow.account),
                  model: String(evRow.model),
                  projectKey: String(evRow.project_key),
                  projectLabel: String(evRow.project_label),
                  input: dIn,
                  output: dOut,
                  cacheRead: dCR,
                  cacheWrite: dCW,
                  reasoning: dRe,
                  unallocated: 0,
                  requests: 0,
                });
                // Clear stale Claude T3 for BOTH the original event day (where the delta was written!) and the new snapshot day!
                if (ev.agent === 'claude') {
                  for (const dayStr of [localTzHelper.dayOf(Number(evRow.slot_ms)), localTzHelper.dayOf(ev.t)]) {
                    if (!touchedClaudeDays.has(dayStr)) {
                      touchedClaudeDays.add(dayStr);
                      this.clearStaleT3ForClaudeDayInTx(dayStr);
                    }
                  }
                }
                mutated = true;
              }
            }
            continue;
          } else {
            continue;
          }
        }
      }

      if (ev.agent === 'claude') {
        const localDay = localTzHelper.dayOf(ev.t);
        if (!touchedClaudeDays.has(localDay)) {
          touchedClaudeDays.add(localDay);
          this.clearStaleT3ForClaudeDayInTx(localDay);
        }
      }

      const ins = insertEvent.run(
        fileId, kh, scope, completeness, granularity, calendarDay, ev.t, slotMs,
        ev.agent, f.account, ev.model, projectKey, projectLabel, sessionId, eventTitle,
        ev.c.input, ev.c.output, ev.c.cacheRead, ev.c.cacheWrite, ev.c.reasoning, ev.c.unallocated ?? 0, ev.c.requests,
        ev.agyStep ?? null, shoalTaskId,
      );
      const eventId = Number(ins.lastInsertRowid);
      if (kh) {
        insertLedger.run(
          kh, eventId, fileId, scope, ev.replaceMode ?? 'once',
          ev.c.input, ev.c.output, ev.c.cacheRead, ev.c.cacheWrite, ev.c.reasoning,
        );
      }
      this.applySlotDeltaInTx({
        slotMs,
        scope,
        completeness,
        calendarDay: calendarDay ?? '',
        agent: ev.agent,
        account: f.account,
        model: ev.model,
        projectKey,
        projectLabel,
        input: ev.c.input,
        output: ev.c.output,
        cacheRead: ev.c.cacheRead,
        cacheWrite: ev.c.cacheWrite,
        reasoning: ev.c.reasoning,
        unallocated: ev.c.unallocated ?? 0,
        requests: ev.c.requests,
      });
      insertSessAct.run(slotMs, sessionId, ev.agent, f.account, projectKey, scope);
      mutated = true;
    }

    // Record Codex thread coverage accurately ('complete' only when full file read cleanly with parsed tokens!)
    const codexTid = state.threadId ?? f.threadId;
    if (f.sourceAgent === 'codex' && codexTid) {
      this.clearStaleT3ForCodexThreadInTx(codexTid);
      const covKind = isFullFileRead && complete && threadTotalTokens > 0 ? 'complete' : 'partial';
      const prevCov = this.db.prepare('SELECT covered_tokens, coverage_kind FROM covered_threads WHERE thread_id = ?').get(codexTid) as
        | { covered_tokens: number; coverage_kind: string }
        | undefined;
      const nextTokens = isFullFileRead
        ? Math.max(prevCov?.covered_tokens ?? 0, threadTotalTokens)
        : (prevCov?.covered_tokens ?? 0) + threadTotalTokens;
      // Only a disk-verified complete row (covered_tokens > 0) locks 'complete'; a 0-token Shoal placeholder must NOT override scanner 'partial'!
      const nextKind =
        (prevCov?.coverage_kind === 'complete' && Number(prevCov.covered_tokens) > 0) || covKind === 'complete'
          ? 'complete'
          : 'partial';
      this.db.prepare(`
        INSERT INTO covered_threads (thread_id, account, covered_tokens, coverage_kind)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(thread_id) DO UPDATE SET
          covered_tokens = excluded.covered_tokens,
          coverage_kind = excluded.coverage_kind
      `).run(codexTid, f.account, nextTokens, nextKind);
    }

    return mutated;
  }

  // ---- T3 Residual Reconciliation (Claude stats-cache.json local day + deduplicated Codex state_5.sqlite) ----

  private reconcileT3Sources(
    claudeConfigDir: string,
    codexHomes: readonly { account: string; root: string }[],
  ): boolean {
    let mutated = false;
    const localTzHelper = new TimeZoneHelper(this.localTz);

    this.runSafely(() => {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const oldT3Count = (this.db.prepare("SELECT COUNT(*) AS c FROM request_events WHERE scope = 'partial_t3'").get() as { c: number }).c;
        if (oldT3Count > 0) {
          this.db.prepare("DELETE FROM request_events WHERE scope = 'partial_t3'").run();
          this.db.prepare("DELETE FROM usage_slots WHERE scope = 'partial_t3'").run();
          this.db.prepare("DELETE FROM session_activity WHERE scope = 'partial_t3'").run();
          mutated = true;
        }
        this.db.prepare('DELETE FROM unverified_forks').run();

        const insertEvent = this.db.prepare(`
          INSERT INTO request_events (
            file_id, dedupe_hash, scope, completeness, granularity, calendar_day, ts_ms, slot_ms,
            agent, account, model, project_key, project_label, session_id, title,
            input, output, cache_read, cache_write, reasoning, unallocated, requests, agy_step, task_id
          ) VALUES (0, NULL, 'partial_t3', 'partial', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, 0, ?, 0, NULL, '')
        `);
        const insertSessAct = this.db.prepare(`
          INSERT OR IGNORE INTO session_activity (slot_ms, session_id, agent, account, project_key, scope)
          VALUES (?, ?, ?, ?, ?, 'partial_t3')
        `);

        // 1. Claude stats-cache.json: aggregate exact Claude (input+output) in LOCAL timezone (matching Claude Code's dailyModelTokens[].date!)
        const statsCachePath = path.join(claudeConfigDir, 'stats-cache.json');
        const cacheEntries = parseClaudeStatsCache(statsCachePath);
        if (cacheEntries.length > 0) {
          const exactInOutByDayModel = new Map<string, number>();
          const addExact = (day: string, model: string, inOut: number) => {
            if (inOut <= 0) return;
            exactInOutByDayModel.set(`${day}|${model}`, (exactInOutByDayModel.get(`${day}|${model}`) ?? 0) + inOut);
          };

          const dbRows = this.db.prepare(`
            SELECT slot_ms, model, SUM(input + output) AS in_out
            FROM usage_slots
            WHERE agent = 'claude' AND completeness = 'exact'
            GROUP BY slot_ms, model
          `).all() as Array<{ slot_ms: number; model: string; in_out: number }>;
          for (const r of dbRows) {
            addExact(localTzHelper.dayOf(Number(r.slot_ms)), r.model, Number(r.in_out));
          }

          // For legacy UTC-hour Shoal buckets: if a bucket straddles local midnight in non-integer TZ (e.g. Asia/Kathmandu +05:45),
          // carry its remaining exact credit across BOTH overlapping local days so it is never double-counted by stats-cache!
          const straddleBuckets: Array<{ dayA: string; dayB: string; model: string; remaining: number }> = [];
          if (this.lastShoalSnapshot) {
            for (const [k, c] of Object.entries(this.lastShoalSnapshot.buckets)) {
              const [hStr, agent, model] = k.split('|');
              if (agent !== 'claude') continue;
              const inOut = c.input + c.output;
              if (inOut <= 0) continue;
              const hMs = Number(hStr);
              const dayA = localTzHelper.dayOf(hMs);
              const dayB = localTzHelper.dayOf(hMs + HOUR_MS - 1);
              if (dayA === dayB) {
                addExact(dayA, model, inOut);
              } else {
                straddleBuckets.push({ dayA, dayB, model, remaining: inOut });
              }
            }
          }

          const sortedCacheEntries = [...cacheEntries].sort((a, b) => a.day.localeCompare(b.day));
          for (const entry of sortedCacheEntries) {
            const exactSameModel = exactInOutByDayModel.get(`${entry.day}|${entry.model}`) ?? 0;
            let residual = Math.max(0, entry.inOutTokens - exactSameModel);
            if (residual > 0 && straddleBuckets.length > 0) {
              for (const sb of straddleBuckets) {
                if (residual <= 0) break;
                if (sb.remaining <= 0 || sb.model !== entry.model) continue;
                if (sb.dayA !== entry.day && sb.dayB !== entry.day) continue;
                const used = Math.min(residual, sb.remaining);
                residual -= used;
                sb.remaining -= used;
              }
            }
            if (residual <= 0) continue;
            const tsMs = localTzHelper.startOfDayMs(entry.day) + 12 * HOUR_MS;
            if (!Number.isFinite(tsMs)) continue;
            const sMs = slotFloor(tsMs);
            const sessId = `partial:claude:${entry.day}`;
            insertEvent.run(
              'day', entry.day, tsMs, sMs,
              'claude', 'default', entry.model, 'ext:claude-archive', 'Claude 早期聚合', sessId,
              `Claude 早期日汇总（${entry.day}，仅非缓存输入+输出）`,
              residual,
            );
            this.applySlotDeltaInTx({
              slotMs: sMs,
              scope: 'partial_t3',
              completeness: 'partial',
              calendarDay: entry.day,
              agent: 'claude',
              account: 'default',
              model: entry.model,
              projectKey: 'ext:claude-archive',
              projectLabel: 'Claude 早期聚合',
              input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, unallocated: residual, requests: 0,
            });
            insertSessAct.run(sMs, sessId, 'claude', 'default', 'ext:claude-archive');
            mutated = true;
          }
        }

        // 2. Codex state_5.sqlite: DEDUPLICATE by threadId across all CODEX_HOMEs before residual/fork emission!
        const coveredMap = new Map<string, { coveredTokens: number; coverageKind: string }>();
        for (const r of this.db.prepare('SELECT thread_id, covered_tokens, coverage_kind FROM covered_threads').all() as Array<{ thread_id: string; covered_tokens: number; coverage_kind: string }>) {
          coveredMap.set(r.thread_id.toLowerCase(), { coveredTokens: Number(r.covered_tokens), coverageKind: r.coverage_kind });
        }

        const mergedThreads = new Map<string, ReturnType<typeof readCodexStateSqlite>[number]>();
        for (const ch of codexHomes) {
          const stateDb = path.join(ch.root, 'state_5.sqlite');
          for (const th of readCodexStateSqlite(stateDb, ch.account)) {
            const tidKey = th.threadId.toLowerCase();
            const prev = mergedThreads.get(tidKey);
            if (!prev) {
              mergedThreads.set(tidKey, { ...th, threadId: tidKey });
            } else {
              prev.tokensUsed = Math.max(prev.tokensUsed, th.tokensUsed);
              prev.updatedAt = Math.max(prev.updatedAt, th.updatedAt);
              prev.isForkChild = prev.isForkChild || th.isForkChild;
              if (!prev.cwd && th.cwd) prev.cwd = th.cwd;
            }
          }
        }

        const insertFork = this.db.prepare(`
          INSERT OR REPLACE INTO unverified_forks (thread_id, account, created_at, tokens_used, source, title)
          VALUES (?, ?, ?, ?, ?, ?)
        `);

        for (const th of mergedThreads.values()) {
          const cov = coveredMap.get(th.threadId);
          if (cov && cov.coverageKind === 'complete') continue;

          if (th.isForkChild) {
            insertFork.run(th.threadId, th.account, th.createdAt, th.tokensUsed, th.source || 'subagent', th.title);
            continue;
          }

          const residual = Math.max(0, th.tokensUsed - (cov?.coveredTokens ?? 0));
          if (residual <= 0) continue;
          const tsMs = th.updatedAt || th.createdAt;
          if (!tsMs) continue;
          const sMs = slotFloor(tsMs);
          const projectKey = th.cwd ? hashProjectKey(th.cwd) : `ext:codex-${th.account}`;
          const projectLabel = th.cwd ? safeProjectDisplayName(th.cwd) : 'Codex 历史归档';
          const sessId = `partial:codex:${th.threadId}`;
          insertEvent.run(
            'session', null, tsMs, sMs,
            'codex', th.account, '', projectKey, projectLabel, sessId, th.title,
            residual,
          );
          this.applySlotDeltaInTx({
            slotMs: sMs,
            scope: 'partial_t3',
            completeness: 'partial',
            calendarDay: '',
            agent: 'codex',
            account: th.account,
            model: '',
            projectKey,
            projectLabel,
            input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, unallocated: residual, requests: 0,
          });
          insertSessAct.run(sMs, sessId, 'codex', th.account, projectKey);
          mutated = true;
        }

        this.db.exec('COMMIT');
      } catch (e) {
        try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw e;
      }
    });

    return mutated;
  }

  /** Re-runs T3 reconciliation using the latest discovery metadata (used by rescan after rescuing failed files). */
  reconcileT3Now(): void {
    const meta = this.lastDiscoveryMeta ?? (() => {
      const d = this.discoverAllFiles();
      return { claudeConfigDir: d.claudeConfigDir, codexHomes: d.codexHomes };
    })();
    this.reconcileT3Sources(meta.claudeConfigDir, meta.codexHomes);
  }

  // ---- Helper to carry forward selected files (vanished OR failed-to-read) from old DB into shadow DB ----
  // NEVER reuses old autoincrement `file_id` / `request_events.id` (prevents ID collisions with freshly scanned shadow rows)!

  private copyFilesToShadowDb(shadowDb: DatabaseSync, fileIds: ReadonlySet<number>, markArchived: boolean): void {
    if (fileIds.size === 0) return;
    const allFiles = this.db.prepare('SELECT * FROM scanned_files').all() as unknown as ScannedFileRow[];
    shadowDb.exec('BEGIN IMMEDIATE');
    try {
      const existsFile = shadowDb.prepare('SELECT file_id FROM scanned_files WHERE canonical_id = ?');
      const insFile = shadowDb.prepare(`
        INSERT INTO scanned_files (
          canonical_id, file_path, source_agent, account, mtime_ms, size, byte_offset,
          records, last_model, last_total, legacy_seq, cwd, project_key, project_label, session_id, title, archived
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insEv = shadowDb.prepare(`
        INSERT INTO request_events (
          file_id, dedupe_hash, scope, completeness, granularity, calendar_day, ts_ms, slot_ms,
          agent, account, model, project_key, project_label, session_id, title,
          input, output, cache_read, cache_write, reasoning, unallocated, requests, agy_step, task_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insLed = shadowDb.prepare(`
        INSERT OR IGNORE INTO request_ledger (
          key_hash, event_id, file_id, scope, replace_mode, input, output, cache_read, cache_write, reasoning
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insSlot = shadowDb.prepare(`
        INSERT INTO usage_slots (
          slot_ms, scope, completeness, calendar_day, agent, account, model, project_key, project_label,
          input, output, cache_read, cache_write, reasoning, unallocated, requests
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(slot_ms, scope, completeness, calendar_day, agent, account, model, project_key)
        DO UPDATE SET
          input = usage_slots.input + excluded.input,
          output = usage_slots.output + excluded.output,
          cache_read = usage_slots.cache_read + excluded.cache_read,
          cache_write = usage_slots.cache_write + excluded.cache_write,
          reasoning = usage_slots.reasoning + excluded.reasoning,
          unallocated = usage_slots.unallocated + excluded.unallocated,
          requests = usage_slots.requests + excluded.requests
      `);
      const insAct = shadowDb.prepare(`
        INSERT OR IGNORE INTO session_activity (slot_ms, session_id, agent, account, project_key, scope)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      const hasShadowLedger = shadowDb.prepare('SELECT event_id FROM request_ledger WHERE key_hash = ?');
      const insCov = shadowDb.prepare(`
        INSERT OR REPLACE INTO covered_threads (thread_id, account, covered_tokens, coverage_kind)
        VALUES (?, ?, ?, ?)
      `);
      const getOldCov = this.db.prepare('SELECT thread_id, account, covered_tokens, coverage_kind FROM covered_threads WHERE thread_id = ?');

      for (const sf of allFiles) {
        if (!fileIds.has(sf.file_id)) continue;
        if (existsFile.get(sf.canonical_id)) continue;

        const fileRes = insFile.run(
          sf.canonical_id, sf.file_path, sf.source_agent, sf.account,
          sf.mtime_ms, sf.size, sf.byte_offset, sf.records, sf.last_model, sf.last_total,
          sf.legacy_seq, sf.cwd, sf.project_key, sf.project_label, sf.session_id, sf.title,
          markArchived ? 1 : sf.archived,
        );
        const newFileId = Number(fileRes.lastInsertRowid);
        const eventIdMap = new Map<number, number>();

        const evs = this.db.prepare('SELECT * FROM request_events WHERE file_id = ?').all(sf.file_id) as Array<Record<string, unknown>>;
        for (const ev of evs) {
          const oldEvId = Number(ev.id);
          const dHash = ev.dedupe_hash as Uint8Array | null;
          // Prevent cross-file duplicate event/slot inflation if another healthy copy already claimed this key in shadow DB!
          if (dHash && hasShadowLedger.get(dHash)) continue;

          const evRes = insEv.run(
            newFileId, dHash,
            String(ev.scope), String(ev.completeness), String(ev.granularity),
            ev.calendar_day ? String(ev.calendar_day) : null,
            Number(ev.ts_ms), Number(ev.slot_ms), String(ev.agent), String(ev.account),
            String(ev.model), String(ev.project_key), String(ev.project_label),
            String(ev.session_id), String(ev.title),
            Number(ev.input), Number(ev.output), Number(ev.cache_read), Number(ev.cache_write),
            Number(ev.reasoning), Number(ev.unallocated), Number(ev.requests),
            ev.agy_step === null || ev.agy_step === undefined ? null : Number(ev.agy_step),
            String(ev.task_id ?? ''),
          );
          const newEvId = Number(evRes.lastInsertRowid);
          eventIdMap.set(oldEvId, newEvId);

          insSlot.run(
            Number(ev.slot_ms), String(ev.scope), String(ev.completeness),
            ev.calendar_day ? String(ev.calendar_day) : '',
            String(ev.agent), String(ev.account), String(ev.model),
            String(ev.project_key), String(ev.project_label),
            Number(ev.input), Number(ev.output), Number(ev.cache_read), Number(ev.cache_write),
            Number(ev.reasoning), Number(ev.unallocated), Number(ev.requests),
          );
          insAct.run(Number(ev.slot_ms), String(ev.session_id), String(ev.agent), String(ev.account), String(ev.project_key), String(ev.scope));
        }

        const leds = this.db.prepare('SELECT * FROM request_ledger WHERE file_id = ?').all(sf.file_id) as Array<Record<string, unknown>>;
        for (const led of leds) {
          const oldEvId = Number(led.event_id);
          let mappedEvId = 0;
          if (oldEvId > 0) {
            const m = eventIdMap.get(oldEvId);
            if (m === undefined) continue;
            mappedEvId = m;
          }
          insLed.run(
            led.key_hash as Uint8Array, mappedEvId, newFileId,
            String(led.scope), String(led.replace_mode),
            Number(led.input), Number(led.output), Number(led.cache_read), Number(led.cache_write), Number(led.reasoning),
          );
        }

        if (sf.source_agent === 'codex') {
          const tid = extractCodexThreadId(sf.file_path) ?? (sf.canonical_id.startsWith('codex:') ? sf.canonical_id.split(':').at(-1) : null);
          if (tid) {
            const cov = getOldCov.get(tid.toLowerCase()) as Record<string, unknown> | undefined;
            if (cov) {
              insCov.run(String(cov.thread_id).toLowerCase(), String(cov.account), Number(cov.covered_tokens), String(cov.coverage_kind));
            }
          }
        }
      }
      shadowDb.exec('COMMIT');
    } catch (e) {
      try { shadowDb.exec('ROLLBACK'); } catch { /* ignore */ }
      throw e;
    }
  }

  // ---- Non-blocking Lossless Shadow Rescan (this.db stays OPEN for reads until millisecond atomic swap!) ----

  async rescan(opts: {
    mode?: 'verify' | 'rebuild_from_disk';
    snapshot?: ShoalOwnershipSnapshot | null;
    settings?: Settings | null;
  } = {}): Promise<UsageIndexingStatus> {
    if (this.closed) return this.status();
    const mode = opts.mode ?? 'verify';
    if (opts.settings !== undefined) this.settings = opts.settings;
    if (opts.snapshot) this.lastShoalSnapshot = opts.snapshot;

    const shadowPath = `${this.dbPath}.shadow.${this.now()}`;
    let shadowEngine: MachineUsageEngine | null = null;
    this.lastError = undefined;

    try {
      // Build shadow index in a completely independent engine instance while live `this.db` continues answering reads!
      shadowEngine = new MachineUsageEngine({
        stateDir: this.stateDir,
        dbPath: shadowPath,
        homeDir: this.homeDir,
        env: this.env,
        platform: this.platform,
        now: this.now,
        settings: this.settings,
        localTz: this.localTz,
      });

      const oldFilesByCanonical = new Map<string, ScannedFileRow>();
      for (const sf of this.db.prepare('SELECT * FROM scanned_files').all() as unknown as ScannedFileRow[]) {
        oldFilesByCanonical.set(sf.canonical_id, sf);
      }

      if (mode === 'verify') {
        const vanishedIds = new Set<number>();
        const activeCodexTids = new Set<string>();
        for (const sf of oldFilesByCanonical.values()) {
          if (sf.archived === 1 || !fs.existsSync(sf.file_path)) {
            vanishedIds.add(sf.file_id);
          } else if (sf.source_agent === 'codex') {
            const tid = extractCodexThreadId(sf.file_path);
            if (tid) activeCodexTids.add(tid.toLowerCase());
          }
        }
        this.copyFilesToShadowDb(shadowEngine.db, vanishedIds, true);

        // Carry forward covered_threads for vanished/archived threads only (active on-disk threads will be re-evaluated by scan!)
        shadowEngine.db.exec('BEGIN IMMEDIATE');
        try {
          const insCov = shadowEngine.db.prepare(
            'INSERT OR IGNORE INTO covered_threads (thread_id, account, covered_tokens, coverage_kind) VALUES (?, ?, ?, ?)',
          );
          for (const cov of this.db.prepare('SELECT * FROM covered_threads').all() as Array<Record<string, unknown>>) {
            const tid = String(cov.thread_id).toLowerCase();
            if (!activeCodexTids.has(tid)) {
              insCov.run(tid, String(cov.account), Number(cov.covered_tokens), String(cov.coverage_kind));
            }
          }
          shadowEngine.db.exec('COMMIT');
        } catch (e) {
          try { shadowEngine.db.exec('ROLLBACK'); } catch { /* ignore */ }
          throw e;
        }
      }

      const prevVersion = this.getMetaInt('index_version', 1);
      shadowEngine.setMeta('index_version', String(prevVersion + 1));

      // 1. Run full scan on independent shadow engine (defer T3 until after failed files are rescued!)
      await shadowEngine.scan({ mode: 'full', snapshot: this.lastShoalSnapshot, settings: this.settings, skipT3: true });
      if (shadowEngine.lastError) {
        throw new Error(`影子重扫未完成：${shadowEngine.lastError}`);
      }

      // 2. In verify mode, rescue prior committed history for BOTH failed files AND partially corrupted files whose re-scan lost tokens!
      if (mode === 'verify' && (shadowEngine.failedCanonicalIds.size > 0 || shadowEngine.corruptedCanonicalIds.size > 0)) {
        const rescueIds = new Set<number>();
        for (const cid of shadowEngine.failedCanonicalIds) {
          const oldSf = oldFilesByCanonical.get(cid);
          if (oldSf) rescueIds.add(oldSf.file_id);
        }
        // Check partially corrupted files: if re-scanned token total < old committed token total, retract partial shadow row and restore full old history!
        for (const cid of shadowEngine.corruptedCanonicalIds) {
          const oldSf = oldFilesByCanonical.get(cid);
          if (!oldSf) continue;
          const oldTok = Number((this.db.prepare(
            'SELECT COALESCE(SUM(input + output + cache_read + cache_write + unallocated), 0) AS t FROM request_events WHERE file_id = ?',
          ).get(oldSf.file_id) as { t: number }).t);
          const shFile = shadowEngine.db.prepare('SELECT file_id FROM scanned_files WHERE canonical_id = ?').get(cid) as { file_id: number } | undefined;
          const newTok = shFile
            ? Number((shadowEngine.db.prepare(
                'SELECT COALESCE(SUM(input + output + cache_read + cache_write + unallocated), 0) AS t FROM request_events WHERE file_id = ?',
              ).get(shFile.file_id) as { t: number }).t)
            : 0;
          if (oldTok > newTok) {
            if (shFile) {
              shadowEngine.db.exec('BEGIN IMMEDIATE');
              try {
                const shEvs = shadowEngine.db.prepare('SELECT id FROM request_events WHERE file_id = ?').all(shFile.file_id) as Array<{ id: number }>;
                for (const se of shEvs) shadowEngine.retractSingleEventInTx(se.id, false);
                shadowEngine.db.prepare('DELETE FROM request_ledger WHERE file_id = ?').run(shFile.file_id);
                shadowEngine.db.prepare('DELETE FROM scanned_files WHERE file_id = ?').run(shFile.file_id);
                shadowEngine.db.exec('COMMIT');
              } catch (e) {
                try { shadowEngine.db.exec('ROLLBACK'); } catch { /* ignore */ }
                throw e;
              }
            }
            rescueIds.add(oldSf.file_id);
          }
        }
        if (rescueIds.size > 0) {
          this.copyFilesToShadowDb(shadowEngine.db, rescueIds, false);
          if (this.lastShoalSnapshot) shadowEngine.syncShoalSnapshot(this.lastShoalSnapshot, true);
        }
      }

      // 3. Reconcile T3 residuals ONCE after ALL exact files (vanished + scanned + rescued) are present in shadow DB!
      shadowEngine.reconcileT3Now();

      // Close shadow cleanly with truncated WAL before atomic swap
      shadowEngine.close();
      shadowEngine = null;

      // Critical section (~2-5ms): close old DB, swap shadow onto live path; if renameSync fails (e.g. Windows EPERM),
      // immediately reopen the original live DB so engine NEVER remains stuck on a closed handle!
      try { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch { /* ignore */ }
      try { this.db.close(); } catch { /* ignore */ }

      try {
        for (const ext of ['-wal', '-shm']) {
          try { fs.rmSync(`${this.dbPath}${ext}`, { force: true }); } catch { /* ignore */ }
          try { fs.rmSync(`${shadowPath}${ext}`, { force: true }); } catch { /* ignore */ }
        }
        fs.renameSync(shadowPath, this.dbPath);
      } catch (swapErr) {
        // Recover original DB handle immediately!
        this.db = this.openDatabase(this.dbPath);
        throw swapErr;
      }

      this.db = this.openDatabase(this.dbPath);
      this.heatmapCache.clear();
      this.ready = true;
      return this.status();
    } catch (e) {
      const msg = (e as Error).message || String(e);
      this.lastError = msg;
      if (shadowEngine) {
        try { shadowEngine.close(); } catch { /* ignore */ }
      }
      for (const ext of ['', '-wal', '-shm']) {
        try { fs.rmSync(`${shadowPath}${ext}`, { force: true }); } catch { /* ignore */ }
      }
      throw new Error(msg);
    }
  }

  // ---- Query Engine (exact boundary precision + 15-min slot acceleration + calendar_day alignment + Shoal merge) ----

  status(includeForkDetails = false): UsageIndexingStatus {
    const forkStats = this.runSafely(() =>
      this.db.prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(tokens_used), 0) AS tot FROM unverified_forks').get() as { cnt: number; tot: number },
    );
    const partialDays = this.runSafely(() =>
      this.db.prepare("SELECT COUNT(DISTINCT calendar_day) AS cnt FROM usage_slots WHERE scope = 'partial_t3' AND calendar_day != ''").get() as { cnt: number },
    );
    const sourcesRaw = this.getMeta('sources_detected', '[]');
    let sourcesDetected: string[] = [];
    try {
      const parsed = JSON.parse(sourcesRaw);
      if (Array.isArray(parsed)) sourcesDetected = parsed.map(String);
    } catch { /* ignore */ }

    const forks: UsageUnverifiedForkEntry[] | undefined = includeForkDetails
      ? (this.db.prepare('SELECT thread_id, account, created_at, tokens_used, source, title FROM unverified_forks ORDER BY tokens_used DESC LIMIT 100').all() as Array<Record<string, unknown>>).map((r) => ({
          threadId: String(r.thread_id),
          account: String(r.account),
          createdAt: Number(r.created_at),
          tokensUsed: Number(r.tokens_used),
          source: String(r.source),
          title: String(r.title),
        }))
      : undefined;

    return {
      ready: this.ready,
      scanning: this.scanning,
      scannedFiles: this.scannedFilesCount,
      totalFiles: this.totalFilesCount,
      lastFullScanAt: this.getMetaInt('last_full_scan_at', 0) || null,
      indexVersion: this.getMetaInt('index_version', 1),
      shoalGen: this.lastShoalSnapshot?.shoalGen ?? 0,
      syncedShoalGen: this.getMetaInt('synced_shoal_gen', 0),
      unverifiedForkCount: Number(forkStats?.cnt ?? 0),
      unverifiedForkTokens: Number(forkStats?.tot ?? 0),
      ...(forks ? { unverifiedForks: forks } : {}),
      partialDaysCount: Number(partialDays?.cnt ?? 0),
      sourcesDetected,
      ...(this.lastError ? { error: this.lastError } : {}),
    };
  }

  /**
   * Queries exact aggregated SQLite rows across `[from, to)`:
   * - For timestamped rows (`calendar_day = ''`): interior full 15-min slots from `usage_slots`, boundary partial slots from `request_events` (`ts_ms`).
   * - For day-granularity T3 rows (`calendar_day != ''`): matched strictly by `[fromDay, toDay]` in the requested `tzHelper`!
   */
  private querySqliteRange(
    from: number | null,
    to: number | null,
    tzHelper: TimeZoneHelper,
    filters: { agent?: string | null; project?: string | null; account?: string | null },
  ): Array<{
    slotMs: number;
    scope: string;
    completeness: UsageCompleteness;
    calendarDay: string;
    agent: AgentKind;
    account: string;
    model: string;
    projectKey: string;
    projectLabel: string;
    c: UsageCounts;
  }> {
    const out: Array<{
      slotMs: number;
      scope: string;
      completeness: UsageCompleteness;
      calendarDay: string;
      agent: AgentKind;
      account: string;
      model: string;
      projectKey: string;
      projectLabel: string;
      c: UsageCounts;
    }> = [];

    const whereExtras: string[] = [];
    const baseArgs: (string | number)[] = [];
    if (filters.agent) { whereExtras.push('agent = ?'); baseArgs.push(filters.agent); }
    if (filters.project) { whereExtras.push('project_key = ?'); baseArgs.push(filters.project); }
    if (filters.account) { whereExtras.push('account = ?'); baseArgs.push(filters.account); }
    const extraSql = whereExtras.length ? ` AND ${whereExtras.join(' AND ')}` : '';

    const pushRow = (r: Record<string, unknown>) => {
      out.push({
        slotMs: Number(r.slot_ms),
        scope: String(r.scope),
        completeness: (String(r.completeness) === 'partial' ? 'partial' : 'exact') as UsageCompleteness,
        calendarDay: String(r.calendar_day ?? ''),
        agent: String(r.agent),
        account: String(r.account),
        model: String(r.model),
        projectKey: String(r.project_key),
        projectLabel: String(r.project_label),
        c: {
          input: Number(r.input),
          output: Number(r.output),
          cacheRead: Number(r.cache_read),
          cacheWrite: Number(r.cache_write),
          reasoning: Number(r.reasoning),
          requests: Number(r.requests),
          ...(Number(r.unallocated) > 0 ? { unallocated: Number(r.unallocated) } : {}),
        },
      });
    };

    // A. Day-granularity calendar_day rows (matched strictly by requested timezone calendar days -> 100% parity with Day Drawer!)
    {
      const calConds = ["calendar_day != ''"];
      const calArgs: (string | number)[] = [];
      if (from !== null) {
        calConds.push('calendar_day >= ?');
        calArgs.push(tzHelper.exactDayOf(from));
      }
      if (to !== null) {
        calConds.push('calendar_day <= ?');
        calArgs.push(tzHelper.exactDayOf(Math.max(0, to - 1)));
      }
      calArgs.push(...baseArgs);
      const calRows = this.db.prepare(
        `SELECT * FROM usage_slots WHERE ${calConds.join(' AND ')}${extraSql}`,
      ).all(...calArgs) as Array<Record<string, unknown>>;
      for (const r of calRows) pushRow(r);
    }

    // B. Timestamped rows (calendar_day = '')
    const startAligned = from === null || from % SLOT_MS === 0;
    const endAligned = to === null || to % SLOT_MS === 0;

    if (startAligned && endAligned) {
      const conds = ["calendar_day = ''"];
      const args: (string | number)[] = [];
      if (from !== null) { conds.push('slot_ms >= ?'); args.push(from); }
      if (to !== null) { conds.push('slot_ms < ?'); args.push(to); }
      args.push(...baseArgs);
      const rows = this.db.prepare(
        `SELECT * FROM usage_slots WHERE ${conds.join(' AND ')}${extraSql}`,
      ).all(...args) as Array<Record<string, unknown>>;
      for (const r of rows) pushRow(r);
      return out;
    }

    const startSlot = from !== null ? slotFloor(from) : null;
    const endSlot = to !== null ? slotFloor(Math.max(0, to - 1)) : null;

    if (startSlot !== null && endSlot !== null && startSlot === endSlot) {
      const rows = this.db.prepare(`
        SELECT slot_ms, scope, completeness, '' AS calendar_day,
               agent, account, model, project_key, MAX(project_label) AS project_label,
               SUM(input) AS input, SUM(output) AS output, SUM(cache_read) AS cache_read,
               SUM(cache_write) AS cache_write, SUM(reasoning) AS reasoning,
               SUM(unallocated) AS unallocated, SUM(requests) AS requests
        FROM request_events
        WHERE calendar_day IS NULL AND slot_ms = ? AND ts_ms >= ? AND ts_ms < ?${extraSql}
        GROUP BY slot_ms, scope, completeness, agent, account, model, project_key
      `).all(startSlot, from!, to!, ...baseArgs) as Array<Record<string, unknown>>;
      for (const r of rows) pushRow(r);
      return out;
    }

    let interiorStart: number | null = from;
    if (from !== null && !startAligned && startSlot !== null) {
      const rows = this.db.prepare(`
        SELECT slot_ms, scope, completeness, '' AS calendar_day,
               agent, account, model, project_key, MAX(project_label) AS project_label,
               SUM(input) AS input, SUM(output) AS output, SUM(cache_read) AS cache_read,
               SUM(cache_write) AS cache_write, SUM(reasoning) AS reasoning,
               SUM(unallocated) AS unallocated, SUM(requests) AS requests
        FROM request_events
        WHERE calendar_day IS NULL AND slot_ms = ? AND ts_ms >= ?${to !== null ? ' AND ts_ms < ?' : ''}${extraSql}
        GROUP BY slot_ms, scope, completeness, agent, account, model, project_key
      `).all(...(to !== null ? [startSlot, from, to, ...baseArgs] : [startSlot, from, ...baseArgs])) as Array<Record<string, unknown>>;
      for (const r of rows) pushRow(r);
      interiorStart = startSlot + SLOT_MS;
    }

    let interiorEnd: number | null = to;
    if (to !== null && !endAligned && endSlot !== null) {
      const rows = this.db.prepare(`
        SELECT slot_ms, scope, completeness, '' AS calendar_day,
               agent, account, model, project_key, MAX(project_label) AS project_label,
               SUM(input) AS input, SUM(output) AS output, SUM(cache_read) AS cache_read,
               SUM(cache_write) AS cache_write, SUM(reasoning) AS reasoning,
               SUM(unallocated) AS unallocated, SUM(requests) AS requests
        FROM request_events
        WHERE calendar_day IS NULL AND slot_ms = ? AND ts_ms < ?${from !== null ? ' AND ts_ms >= ?' : ''}${extraSql}
        GROUP BY slot_ms, scope, completeness, agent, account, model, project_key
      `).all(...(from !== null ? [endSlot, to, from, ...baseArgs] : [endSlot, to, ...baseArgs])) as Array<Record<string, unknown>>;
      for (const r of rows) pushRow(r);
      interiorEnd = endSlot;
    }

    if (interiorStart === null || interiorEnd === null || interiorStart < interiorEnd) {
      const conds = ["calendar_day = ''"];
      const args: (string | number)[] = [];
      if (interiorStart !== null) { conds.push('slot_ms >= ?'); args.push(interiorStart); }
      if (interiorEnd !== null) { conds.push('slot_ms < ?'); args.push(interiorEnd); }
      args.push(...baseArgs);
      const rows = this.db.prepare(
        `SELECT * FROM usage_slots WHERE ${conds.join(' AND ')}${extraSql}`,
      ).all(...args) as Array<Record<string, unknown>>;
      for (const r of rows) pushRow(r);
    }

    return out;
  }

  private queryFilterOptions(snapshot: ShoalOwnershipSnapshot | null): UsageReport['filters'] {
    const agentSet = new Set<string>();
    const accountSet = new Set<string>();
    const projectMap = new Map<string, UsageFilterOption>();

    if (snapshot) {
      for (const k of Object.keys(snapshot.buckets)) {
        const [, agent, , taskId] = k.split('|');
        if (agent) agentSet.add(agent);
        accountSet.add('default');
        const pid = snapshot.liveTaskMeta[taskId]?.projectId ?? snapshot.tasks[taskId]?.projectId ?? '';
        const isLiveProject = Boolean(pid && snapshot.liveProjectNames[pid]);
        const pname = snapshot.liveProjectNames[pid] ?? snapshot.projects[pid] ?? '';
        if (pid) {
          // Deleted historical Shoal projects lack live privacy metadata -> ALWAYS treat as private!
          projectMap.set(pid, { key: pid, label: pname || '未知项目', private: !isLiveProject });
        }
      }
    }

    const dbAgents = this.db.prepare('SELECT DISTINCT agent FROM usage_slots').all() as Array<{ agent: string }>;
    for (const r of dbAgents) if (r.agent) agentSet.add(r.agent);

    const dbAccounts = this.db.prepare('SELECT DISTINCT account FROM usage_slots').all() as Array<{ account: string }>;
    for (const r of dbAccounts) if (r.account) accountSet.add(r.account);

    const dbProjects = this.db.prepare('SELECT project_key, MAX(project_label) AS label FROM usage_slots GROUP BY project_key').all() as Array<{ project_key: string; label: string }>;
    for (const r of dbProjects) {
      if (r.project_key && !projectMap.has(r.project_key)) {
        projectMap.set(r.project_key, { key: r.project_key, label: r.label || '外部工作区', private: true });
      }
    }

    return {
      agents: [...agentSet].sort().map((k) => ({ key: k, label: AGENT_LABEL[k] ?? k })),
      accounts: [...accountSet].sort().map((k) => ({ key: k, label: k === 'default' ? '默认账号' : k })),
      projects: [...projectMap.values()].sort((a, b) => a.label.localeCompare(b.label, 'zh-CN')),
    };
  }

  queryReport(params: UsageQueryParams, snapshot: ShoalOwnershipSnapshot | null): UsageReport {
    const scope = params.scope;
    const effSnap = this.resolveConsistentSnapshot(scope, snapshot);
    const tz = normalizeTimeZone(params.tz);
    const tzHelper = new TimeZoneHelper(tz);
    const overrides = this.loadPricingOverrides();
    const from = params.from;
    const to = params.to;
    const filterAgent = params.agent?.trim() || null;
    const filterProject = params.project?.trim() || null;
    const filterAccount = params.account?.trim() || null;

    const total = zeroCounts();
    const groups = {
      vendor: new Map<string, UsageRow>(),
      model: new Map<string, UsageRow>(),
      agent: new Map<string, UsageRow>(),
      task: new Map<string, UsageRow>(),
      project: new Map<string, UsageRow>(),
      account: new Map<string, UsageRow>(),
    };
    const hours = new Map<number, { t: number; costUsd: number; hasPriced: boolean } & UsageCounts>();
    const daily = new Map<string, {
      day: string;
      t: number;
      c: UsageCounts;
      costUsd: number;
      hasPriced: boolean;
      pricedTokens: number;
      completeness: UsageCompleteness;
      sessions: Set<string>;
    }>();
    const activeSessions = new Set<string>();
    const rowSessions = {
      agent: new Map<string, Set<string>>(),
      project: new Map<string, Set<string>>(),
      account: new Map<string, Set<string>>(),
    };
    const costAcc = new Map<string, { costUsd: number; pricedTokens: number; unpricedTokens: number; hasPriced: boolean }>();

    let since: number | null = null;
    let totalCostUsd = 0;
    let totalPricedTokens = 0;
    let totalUnpricedTokens = 0;
    let hasAnyPriced = false;
    let partialTokens = 0;
    let shoalBackfillTokens = 0;
    let approximateBoundary = false;

    const getRow = (m: Map<string, UsageRow>, key: string, init: () => Omit<UsageRow, keyof UsageCounts | 'key'>) => {
      let r = m.get(key);
      if (!r) m.set(key, (r = { key, ...init(), ...zeroCounts() }));
      return r;
    };

    const addCostToKey = (bucketId: string, est: ReturnType<typeof estimateCountsCost>) => {
      let acc = costAcc.get(bucketId);
      if (!acc) {
        acc = { costUsd: 0, pricedTokens: 0, unpricedTokens: 0, hasPriced: false };
        costAcc.set(bucketId, acc);
      }
      if (est.costUsd !== null) {
        acc.costUsd += est.costUsd;
        acc.hasPriced = true;
      }
      acc.pricedTokens += est.pricedTokens;
      acc.unpricedTokens += est.unpricedTokens;
    };

    const trackRowSess = (map: Map<string, Set<string>>, key: string, sid: string) => {
      let s = map.get(key);
      if (!s) { s = new Set(); map.set(key, s); }
      s.add(sid);
    };

    const ingestContribution = (item: {
      tsMs: number;
      calendarDay?: string;
      agent: AgentKind;
      account: string;
      model: string;
      projectKey: string;
      projectLabel: string;
      projectDeleted?: boolean;
      projectPrivate?: boolean;
      taskId?: string;
      taskLabel?: string;
      taskDeleted?: boolean;
      completeness: UsageCompleteness;
      sourceKind: 'shoal' | 'external' | 'partial';
      c: UsageCounts;
    }) => {
      const { tsMs, agent, account, model, projectKey, projectLabel, c } = item;
      const est = estimateCountsCost(model, c, overrides);
      add(total, c);
      if (est.costUsd !== null) {
        totalCostUsd += est.costUsd;
        hasAnyPriced = true;
      }
      totalPricedTokens += est.pricedTokens;
      totalUnpricedTokens += est.unpricedTokens;
      if (item.completeness === 'partial') partialTokens += usageTotal(c);

      const vendor = vendorOf(model, agent);
      add(getRow(groups.vendor, vendor, () => ({ label: vendor })), c);
      addCostToKey(`vendor:${vendor}`, est);

      add(getRow(groups.model, model, () => ({ label: model || '未知模型', vendor })), c);
      addCostToKey(`model:${model}`, est);

      add(getRow(groups.agent, agent, () => ({ label: AGENT_LABEL[agent] ?? agent })), c);
      addCostToKey(`agent:${agent}`, est);

      const accRow = getRow(groups.account, account, () => ({
        label: account === 'default' ? '默认账号' : account,
        agents: [],
      }));
      if (!accRow.agents!.includes(agent)) accRow.agents!.push(agent);
      add(accRow, c);
      addCostToKey(`account:${account}`, est);

      const projRow = getRow(groups.project, projectKey, () => ({
        label: projectLabel || '未知项目',
        deleted: item.projectDeleted,
        private: item.projectPrivate,
        agents: [],
        sourceKind: item.sourceKind === 'shoal' ? 'shoal' : 'external',
      }));
      if (!projRow.agents!.includes(agent)) projRow.agents!.push(agent);
      if (projRow.sourceKind && projRow.sourceKind !== (item.sourceKind === 'shoal' ? 'shoal' : 'external')) {
        projRow.sourceKind = 'mixed';
      }
      if (item.projectPrivate) projRow.private = true;
      add(projRow, c);
      addCostToKey(`project:${projectKey}`, est);

      if (item.taskId !== undefined) {
        const taskRow = getRow(groups.task, item.taskId, () => ({
          label: item.taskLabel ?? '已删除的任务（标题未记录）',
          project: projectLabel,
          ...(projectKey ? { projectId: projectKey } : {}),
          deleted: item.taskDeleted,
          private: item.projectPrivate,
          agents: [],
          sourceKind: 'shoal',
        }));
        if (!taskRow.agents!.includes(agent)) taskRow.agents!.push(agent);
        add(taskRow, c);
        addCostToKey(`task:${item.taskId}`, est);
      }

      // Align hour key to local clock hour in requested IANA timezone (fixes +05:30 / +05:45 AND +14:00 calendar_day hourly chart!)
      const effectiveHourTs = item.calendarDay
        ? tzHelper.startOfDayMs(item.calendarDay) + 12 * HOUR_MS
        : tsMs;
      const localHourStart = tzHelper.startOfLocalHourMs(effectiveHourTs);
      let hr = hours.get(localHourStart);
      if (!hr) {
        hr = { t: localHourStart, costUsd: 0, hasPriced: false, ...zeroCounts() };
        hours.set(localHourStart, hr);
      }
      add(hr, c);
      if (est.costUsd !== null) {
        hr.costUsd += est.costUsd;
        hr.hasPriced = true;
      }

      const day = item.calendarDay || tzHelper.dayOf(tsMs);
      let dp = daily.get(day);
      if (!dp) {
        dp = {
          day,
          t: tzHelper.startOfDayMs(day),
          c: zeroCounts(),
          costUsd: 0,
          hasPriced: false,
          pricedTokens: 0,
          completeness: item.completeness,
          sessions: new Set(),
        };
        daily.set(day, dp);
      }
      add(dp.c, c);
      if (est.costUsd !== null) {
        dp.costUsd += est.costUsd;
        dp.hasPriced = true;
      }
      dp.pricedTokens += est.pricedTokens;
      if (item.completeness === 'partial') dp.completeness = 'partial';
    };

    // 1. Ingest Shoal buckets from same-generation snapshot
    if (effSnap) {
      const checkNonIntegerTz = (from !== null && from % HOUR_MS !== 0) || (to !== null && to % HOUR_MS !== 0) || !tzHelper.isIntegerHourOffsetAt(from ?? this.now());
      for (const [k, c] of Object.entries(effSnap.buckets)) {
        const [hStr, agent0, model, taskId] = k.split('|');
        const hour = Number(hStr);
        const agent = agent0 as AgentKind;
        since = since === null ? hour : Math.min(since, hour);

        if ((from !== null && hour < from) || (to !== null && hour >= to)) {
          if (checkNonIntegerTz && ((from !== null && hour + HOUR_MS > from && hour < from) || (to !== null && hour < to && hour + HOUR_MS > to))) {
            approximateBoundary = true;
          }
          continue;
        }
        if (checkNonIntegerTz) approximateBoundary = true;

        const liveT = effSnap.liveTaskMeta[taskId];
        const snapT = effSnap.tasks[taskId];
        const projectId = liveT?.projectId ?? snapT?.projectId ?? '';
        const isLiveProj = Boolean(projectId && effSnap.liveProjectNames[projectId]);
        const projectName = effSnap.liveProjectNames[projectId] ?? effSnap.projects[projectId] ?? '';
        const account = 'default';

        if (filterAgent && agent !== filterAgent) continue;
        if (filterAccount && account !== filterAccount) continue;
        if (filterProject && projectId !== filterProject) continue;

        const sid = `shoal-task:${taskId || 'unknown'}:${hour}`;
        const dayKey = tzHelper.dayOf(hour);
        ingestContribution({
          tsMs: hour,
          agent,
          account,
          model,
          projectKey: projectId,
          projectLabel: projectName || '未知项目',
          projectDeleted: !isLiveProj,
          projectPrivate: !isLiveProj, // Deleted historical Shoal projects MUST default to private!
          taskId,
          taskLabel: liveT?.title ?? snapT?.title ?? '已删除的任务（标题未记录）',
          taskDeleted: !liveT,
          completeness: 'exact',
          sourceKind: 'shoal',
          c,
        });

        const taskSessKey = taskId ? `task:${taskId}` : sid;
        activeSessions.add(taskSessKey);
        daily.get(dayKey)?.sessions.add(taskSessKey);
        trackRowSess(rowSessions.agent, agent, taskSessKey);
        trackRowSess(rowSessions.project, projectId, taskSessKey);
        trackRowSess(rowSessions.account, account, taskSessKey);
      }
    }

    // 2. If scope === 'all', merge SQLite External + shoal_backfill + partial_t3!
    if (scope === 'all') {
      this.runSafely(() => {
        const minRow = this.db.prepare('SELECT MIN(slot_ms) AS m FROM usage_slots').get() as { m: number | null } | undefined;
        if (minRow?.m !== null && minRow?.m !== undefined) {
          since = since === null ? Number(minRow.m) : Math.min(since, Number(minRow.m));
        }

        const rows = this.querySqliteRange(from, to, tzHelper, {
          agent: filterAgent,
          project: filterProject,
          account: filterAccount,
        });

        for (const r of rows) {
          if (r.scope === 'shoal_backfill') shoalBackfillTokens += usageTotal(r.c);
          const isLiveShoalProj = Boolean(r.scope === 'shoal_backfill' && effSnap?.liveProjectNames[r.projectKey]);
          ingestContribution({
            tsMs: r.slotMs,
            calendarDay: r.calendarDay || undefined,
            agent: r.agent,
            account: r.account,
            model: r.model,
            projectKey: r.projectKey,
            projectLabel: r.projectLabel,
            projectPrivate: !isLiveShoalProj,
            completeness: r.completeness,
            sourceKind: r.scope === 'partial_t3' ? 'partial' : r.scope === 'shoal_backfill' ? 'shoal' : 'external',
            c: r.c,
          });
          // Track day-granularity T3 sessions by calendar_day so extreme TZ (+14:00) keeps session count aligned with total!
          if (r.calendarDay) {
            const pSid = `partial:${r.agent}:${r.calendarDay}`;
            activeSessions.add(pSid);
            daily.get(r.calendarDay)?.sessions.add(pSid);
            trackRowSess(rowSessions.agent, r.agent, pSid);
            trackRowSess(rowSessions.project, r.projectKey, pSid);
            trackRowSess(rowSessions.account, r.account, pSid);
          }
        }

        // Attribute shoal_backfill rows into byTask ranking (lightweight scoped query)
        if (shoalBackfillTokens > 0) {
          const bfConds = ["scope = 'shoal_backfill'", "task_id != ''"];
          const bfArgs: (string | number)[] = [];
          if (from !== null) { bfConds.push('ts_ms >= ?'); bfArgs.push(from); }
          if (to !== null) { bfConds.push('ts_ms < ?'); bfArgs.push(to); }
          if (filterAgent) { bfConds.push('agent = ?'); bfArgs.push(filterAgent); }
          if (filterProject) { bfConds.push('project_key = ?'); bfArgs.push(filterProject); }
          if (filterAccount) { bfConds.push('account = ?'); bfArgs.push(filterAccount); }
          const bfRows = this.db.prepare(`
            SELECT task_id, agent, model, project_key, project_label, title,
                   SUM(input) AS input, SUM(output) AS output, SUM(cache_read) AS cache_read,
                   SUM(cache_write) AS cache_write, SUM(reasoning) AS reasoning, SUM(requests) AS requests
            FROM request_events
            WHERE ${bfConds.join(' AND ')}
            GROUP BY task_id, agent, model, project_key
          `).all(...bfArgs) as Array<Record<string, unknown>>;
          for (const br of bfRows) {
            const tid = String(br.task_id);
            const ag = String(br.agent) as AgentKind;
            const mod = String(br.model);
            const pk = String(br.project_key);
            const liveT = effSnap?.liveTaskMeta[tid];
            const snapT = effSnap?.tasks[tid];
            const isLiveProj = Boolean(pk && effSnap?.liveProjectNames[pk]);
            const c: UsageCounts = {
              input: Number(br.input),
              output: Number(br.output),
              cacheRead: Number(br.cache_read),
              cacheWrite: Number(br.cache_write),
              reasoning: Number(br.reasoning),
              requests: Number(br.requests),
            };
            const taskRow = getRow(groups.task, tid, () => ({
              label: liveT?.title ?? snapT?.title ?? String(br.title || '已删除的任务（标题未记录）'),
              project: effSnap?.liveProjectNames[pk] ?? effSnap?.projects[pk] ?? String(br.project_label || ''),
              ...(pk ? { projectId: pk } : {}),
              deleted: !liveT,
              private: !isLiveProj,
              agents: [],
              sourceKind: 'shoal',
            }));
            if (!taskRow.agents!.includes(ag)) taskRow.agents!.push(ag);
            add(taskRow, c);
            addCostToKey(`task:${tid}`, estimateCountsCost(mod, c, overrides));
          }
        }

        // Exact distinct active sessions: use request_events on non-slot-aligned boundaries so zero-request windows never report 1 session!
        const startAligned = from === null || from % SLOT_MS === 0;
        const endAligned = to === null || to % SLOT_MS === 0;
        const extraConds: string[] = [];
        const extraArgs: (string | number)[] = [];
        if (filterAgent) { extraConds.push('agent = ?'); extraArgs.push(filterAgent); }
        if (filterProject) { extraConds.push('project_key = ?'); extraArgs.push(filterProject); }
        if (filterAccount) { extraConds.push('account = ?'); extraArgs.push(filterAccount); }
        const extraSql = extraConds.length ? ` AND ${extraConds.join(' AND ')}` : '';

        const ingestSessionRow = (a: { slot_ms: number; session_id: string; agent: string; account: string; project_key: string }) => {
          activeSessions.add(a.session_id);
          const dayKey = tzHelper.dayOf(Number(a.slot_ms));
          daily.get(dayKey)?.sessions.add(a.session_id);
          trackRowSess(rowSessions.agent, a.agent, a.session_id);
          trackRowSess(rowSessions.project, a.project_key, a.session_id);
          trackRowSess(rowSessions.account, a.account, a.session_id);
        };

        if (startAligned && endAligned) {
          const actConds = ['1=1'];
          const actArgs: (string | number)[] = [];
          if (from !== null) { actConds.push('slot_ms >= ?'); actArgs.push(from); }
          if (to !== null) { actConds.push('slot_ms < ?'); actArgs.push(to); }
          const actRows = this.db.prepare(
            `SELECT slot_ms, session_id, agent, account, project_key FROM session_activity WHERE ${actConds.join(' AND ')}${extraSql}`,
          ).all(...actArgs, ...extraArgs) as Array<{ slot_ms: number; session_id: string; agent: string; account: string; project_key: string }>;
          for (const a of actRows) ingestSessionRow(a);
        } else {
          // Exact request_events scan on boundary slots + interior session_activity
          const startSlot = from !== null ? slotFloor(from) : null;
          const endSlot = to !== null ? slotFloor(Math.max(0, to - 1)) : null;
          const exactBoundarySlots = new Set<number>();
          if (startSlot !== null && !startAligned) exactBoundarySlots.add(startSlot);
          if (endSlot !== null && !endAligned) exactBoundarySlots.add(endSlot);

          for (const bSlot of exactBoundarySlots) {
            const c = ['slot_ms = ?'];
            const a: (string | number)[] = [bSlot];
            if (from !== null) { c.push('ts_ms >= ?'); a.push(from); }
            if (to !== null) { c.push('ts_ms < ?'); a.push(to); }
            const bRows = this.db.prepare(
              `SELECT DISTINCT slot_ms, session_id, agent, account, project_key FROM request_events WHERE ${c.join(' AND ')}${extraSql}`,
            ).all(...a, ...extraArgs) as Array<{ slot_ms: number; session_id: string; agent: string; account: string; project_key: string }>;
            for (const row of bRows) ingestSessionRow(row);
          }

          const intStart = startSlot !== null && !startAligned ? startSlot + SLOT_MS : from;
          const intEnd = endSlot !== null && !endAligned ? endSlot : to;
          if (intStart === null || intEnd === null || intStart < intEnd) {
            const actConds = ['1=1'];
            const actArgs: (string | number)[] = [];
            if (intStart !== null) { actConds.push('slot_ms >= ?'); actArgs.push(intStart); }
            if (intEnd !== null) { actConds.push('slot_ms < ?'); actArgs.push(intEnd); }
            const actRows = this.db.prepare(
              `SELECT slot_ms, session_id, agent, account, project_key FROM session_activity WHERE ${actConds.join(' AND ')}${extraSql}`,
            ).all(...actArgs, ...extraArgs) as Array<{ slot_ms: number; session_id: string; agent: string; account: string; project_key: string }>;
            for (const a of actRows) ingestSessionRow(a);
          }
        }
      });
    }

    const finalizeRows = (m: Map<string, UsageRow>, prefix: string, sessMap?: Map<string, Set<string>>): UsageRow[] =>
      [...m.values()]
        .map((r) => {
          const ca = costAcc.get(`${prefix}:${r.key}`);
          const sc = sessMap?.get(r.key)?.size;
          return {
            ...r,
            costUsd: ca?.hasPriced ? ca.costUsd : null,
            pricedTokens: ca?.pricedTokens ?? 0,
            unpricedTokens: ca?.unpricedTokens ?? 0,
            ...(sc !== undefined ? { sessions: sc } : {}),
          };
        })
        .sort((a, b) => usageTotal(b) - usageTotal(a));

    const dailyArr: UsageDailyPoint[] = [...daily.values()]
      .sort((a, b) => a.day.localeCompare(b.day))
      .map((d) => ({
        day: d.day,
        t: d.t,
        ...d.c,
        sessions: d.sessions.size,
        costUsd: d.hasPriced ? d.costUsd : null,
        pricedTokens: d.pricedTokens,
        completeness: d.completeness,
      }));

    const hoursArr = [...hours.values()]
      .sort((a, b) => a.t - b.t)
      .map(({ hasPriced, costUsd, ...rest }) => ({
        ...rest,
        costUsd: hasPriced ? costUsd : null,
      }));

    const totalTok = usageTotal(total);
    const indexing = this.status(true);

    return {
      from,
      to,
      since,
      // Stable scan timestamp (never this.now()!) so downstream heatmap effect doesn't refetch every 10s!
      scannedAt: Math.max(effSnap?.scannedAt ?? 0, indexing.lastFullScanAt ?? 0),
      total,
      byVendor: finalizeRows(groups.vendor, 'vendor'),
      byModel: finalizeRows(groups.model, 'model'),
      byAgent: finalizeRows(groups.agent, 'agent', rowSessions.agent),
      byTask: finalizeRows(groups.task, 'task'),
      byProject: finalizeRows(groups.project, 'project', rowSessions.project),
      byAccount: finalizeRows(groups.account, 'account', rowSessions.account),
      hours: hoursArr,
      daily: dailyArr,
      scope,
      tz,
      summary: {
        sessions: activeSessions.size,
        activeDays: dailyArr.filter((d) => usageTotal(d) > 0).length,
        costUsd: hasAnyPriced ? totalCostUsd : null,
        pricedTokens: totalPricedTokens,
        unpricedTokens: totalUnpricedTokens,
        costCoverageRatio: totalTok > 0 ? totalPricedTokens / totalTok : null,
        pricingVersion: PRICING_TABLE_VERSION,
        ...(approximateBoundary ? { approximateBoundary: true } : {}),
        unverifiedForkCount: indexing.unverifiedForkCount,
        unverifiedForkTokens: indexing.unverifiedForkTokens,
        partialTokens,
        shoalBackfillTokens,
      },
      filters: this.queryFilterOptions(effSnap),
      indexing,
    };
  }

  queryHeatmap(params: HeatmapQueryParams, snapshot: ShoalOwnershipSnapshot | null): UsageHeatmapResponse {
    const effSnap = this.resolveConsistentSnapshot(params.scope, snapshot);
    const tz = normalizeTimeZone(params.tz);
    const tzHelper = new TimeZoneHelper(tz);
    const numDays = Math.min(730, Math.max(30, params.days ?? 365));
    const todayDay = tzHelper.exactDayOf(this.now());
    const fromDay = tzHelper.addDays(todayDay, -(numDays - 1));
    const toDay = todayDay;

    const indexVersion = this.getMetaInt('index_version', 1);
    const shoalEpoch = effSnap?.shoalEpoch ?? '';
    const shoalGen = effSnap?.shoalGen ?? 0;
    const cacheKey = `${indexVersion}|${shoalEpoch}|${shoalGen}|${tz}|${params.scope}|${fromDay}|${toDay}|${params.agent ?? ''}|${params.project ?? ''}|${params.account ?? ''}`;
    const cached = this.heatmapCache.get(cacheKey);
    if (cached) return cached;

    const fromMs = tzHelper.startOfDayMs(fromDay);
    const toMs = tzHelper.startOfDayMs(tzHelper.nextDay(toDay));

    const rep = this.queryReport(
      {
        from: fromMs,
        to: toMs,
        scope: params.scope,
        tz,
        agent: params.agent,
        project: params.project,
        account: params.account,
      },
      effSnap,
    );

    const byDay = new Map<string, UsageDailyPoint>();
    for (const d of rep.daily ?? []) byDay.set(d.day, d);

    const rawTotals: number[] = [];
    const days: UsageHeatmapDay[] = [];
    let activeDays = 0;
    let totalTokens = 0;
    let maxDayTokens = 0;

    for (let i = 0; i < numDays; i++) {
      const day = tzHelper.addDays(fromDay, i);
      const d = byDay.get(day);
      const tot = d ? usageTotal(d) : 0;
      if (tot > 0) {
        activeDays++;
        totalTokens += tot;
        maxDayTokens = Math.max(maxDayTokens, tot);
        rawTotals.push(tot);
      }
      days.push({
        day,
        total: tot,
        input: d?.input ?? 0,
        output: d?.output ?? 0,
        cacheRead: d?.cacheRead ?? 0,
        cacheWrite: d?.cacheWrite ?? 0,
        unallocated: d?.unallocated ?? 0,
        requests: d?.requests ?? 0,
        sessions: d?.sessions ?? 0,
        costUsd: d?.costUsd ?? null,
        completeness: d?.completeness ?? 'exact',
        level: 0,
      });
    }

    if (rawTotals.length > 0) {
      rawTotals.sort((a, b) => a - b);
      const q1 = rawTotals[Math.floor(rawTotals.length * 0.25)] ?? 1;
      const q2 = rawTotals[Math.floor(rawTotals.length * 0.5)] ?? q1;
      const q3 = rawTotals[Math.floor(rawTotals.length * 0.8)] ?? q2;
      for (const cell of days) {
        if (cell.total <= 0) cell.level = 0;
        else if (cell.total <= q1) cell.level = 1;
        else if (cell.total <= q2) cell.level = 2;
        else if (cell.total <= q3) cell.level = 3;
        else cell.level = 4;
      }
    }

    const res: UsageHeatmapResponse = {
      tz,
      scope: params.scope,
      fromDay,
      toDay,
      totalDays: numDays,
      activeDays,
      totalTokens,
      maxDayTokens,
      indexVersion,
      days,
    };
    if (this.heatmapCache.size >= 32) this.heatmapCache.clear();
    this.heatmapCache.set(cacheKey, res);
    return res;
  }

  queryDay(params: DayQueryParams, snapshot: ShoalOwnershipSnapshot | null): UsageDayResponse {
    const effSnap = this.resolveConsistentSnapshot(params.scope, snapshot);
    const tz = normalizeTimeZone(params.tz);
    const tzHelper = new TimeZoneHelper(tz);
    const overrides = this.loadPricingOverrides();
    const fromMs = tzHelper.startOfDayMs(params.day);
    const toMs = tzHelper.startOfDayMs(tzHelper.nextDay(params.day));
    const page = Math.max(1, params.page ?? 1);
    const pageSize = Math.min(100, Math.max(5, params.pageSize ?? 25));
    const filterAgent = params.agent?.trim() || null;
    const filterProject = params.project?.trim() || null;
    const filterAccount = params.account?.trim() || null;

    const total = zeroCounts();
    let totalCost = 0;
    let totalPriced = 0;
    let hasPriced = false;

    const hourMap = new Map<number, { t: number; hour: number; costUsd: number; hasPriced: boolean } & UsageCounts>();
    const sessionMap = new Map<string, {
      sessionId: string;
      taskId?: string;
      agent: AgentKind;
      account: string;
      projectKey: string;
      projectLabel: string;
      projectPrivate: boolean;
      title: string;
      models: Set<string>;
      firstAt: number;
      lastAt: number;
      source: 'shoal' | 'shoal_backfill' | 'external' | 'partial';
      completeness: UsageCompleteness;
      c: UsageCounts;
      costUsd: number;
      hasPriced: boolean;
    }>();

    const addHour = (tsMs: number, c: UsageCounts, est: ReturnType<typeof estimateCountsCost>) => {
      const hIdx = tzHelper.localHourOf(tsMs);
      const hStart = tzHelper.startOfLocalHourMs(tsMs);
      let hr = hourMap.get(hIdx);
      if (!hr) {
        hr = { t: hStart, hour: hIdx, costUsd: 0, hasPriced: false, ...zeroCounts() };
        hourMap.set(hIdx, hr);
      }
      add(hr, c);
      if (est.costUsd !== null) {
        hr.costUsd += est.costUsd;
        hr.hasPriced = true;
      }
    };

    // 1. Shoal sessions from same-generation snapshot
    if (effSnap) {
      for (const [k, c] of Object.entries(effSnap.buckets)) {
        const [hStr, agent0, model, taskId] = k.split('|');
        const hour = Number(hStr);
        if (hour < fromMs || hour >= toMs) continue;
        const agent = agent0 as AgentKind;
        const liveT = effSnap.liveTaskMeta[taskId];
        const snapT = effSnap.tasks[taskId];
        const projectId = liveT?.projectId ?? snapT?.projectId ?? '';
        const isLiveProj = Boolean(projectId && effSnap.liveProjectNames[projectId]);
        const projectName = effSnap.liveProjectNames[projectId] ?? effSnap.projects[projectId] ?? '';

        if (filterAgent && agent !== filterAgent) continue;
        if (filterAccount && filterAccount !== 'default') continue;
        if (filterProject && projectId !== filterProject) continue;

        const est = estimateCountsCost(model, c, overrides);
        add(total, c);
        if (est.costUsd !== null) { totalCost += est.costUsd; hasPriced = true; }
        totalPriced += est.pricedTokens;
        addHour(hour, c, est);

        const sid = `shoal:${taskId || 'unknown'}`;
        let row = sessionMap.get(sid);
        if (!row) {
          row = {
            sessionId: sid,
            taskId: taskId || undefined,
            agent,
            account: 'default',
            projectKey: projectId,
            projectLabel: projectName || '未知项目',
            projectPrivate: !isLiveProj, // Deleted historical projects stay private!
            title: liveT?.title ?? snapT?.title ?? '已删除的任务',
            models: new Set(),
            firstAt: hour,
            lastAt: hour + HOUR_MS - 1,
            source: 'shoal',
            completeness: 'exact',
            c: zeroCounts(),
            costUsd: 0,
            hasPriced: false,
          };
          sessionMap.set(sid, row);
        }
        if (model) row.models.add(model);
        row.firstAt = Math.min(row.firstAt, hour);
        row.lastAt = Math.max(row.lastAt, hour);
        add(row.c, c);
        if (est.costUsd !== null) { row.costUsd += est.costUsd; row.hasPriced = true; }
      }
    }

    // 2. SQLite External / shoal_backfill / partial_t3 sessions via index-backed UNION ALL (no OR full table scan!)
    if (params.scope === 'all') {
      this.runSafely(() => {
        const extraConds: string[] = [];
        const extraArgs: (string | number)[] = [];
        if (filterAgent) { extraConds.push('agent = ?'); extraArgs.push(filterAgent); }
        if (filterProject) { extraConds.push('project_key = ?'); extraArgs.push(filterProject); }
        if (filterAccount) { extraConds.push('account = ?'); extraArgs.push(filterAccount); }
        const extraSql = extraConds.length ? ` AND ${extraConds.join(' AND ')}` : '';

        const cols = `scope, completeness, calendar_day, ts_ms, agent, account, model, project_key, project_label,
                      session_id, title, input, output, cache_read, cache_write, reasoning, unallocated, requests, task_id`;
        const evRows = this.db.prepare(`
          SELECT ${cols} FROM request_events WHERE calendar_day IS NULL AND ts_ms >= ? AND ts_ms < ?${extraSql}
          UNION ALL
          SELECT ${cols} FROM request_events WHERE calendar_day = ?${extraSql}
        `).all(fromMs, toMs, ...extraArgs, params.day, ...extraArgs) as Array<Record<string, unknown>>;

        for (const r of evRows) {
          const c: UsageCounts = {
            input: Number(r.input),
            output: Number(r.output),
            cacheRead: Number(r.cache_read),
            cacheWrite: Number(r.cache_write),
            reasoning: Number(r.reasoning),
            requests: Number(r.requests),
            ...(Number(r.unallocated) > 0 ? { unallocated: Number(r.unallocated) } : {}),
          };
          const model = String(r.model);
          const tsMs = Number(r.ts_ms);
          const calDay = r.calendar_day ? String(r.calendar_day) : '';
          const est = estimateCountsCost(model, c, overrides);
          add(total, c);
          if (est.costUsd !== null) { totalCost += est.costUsd; hasPriced = true; }
          totalPriced += est.pricedTokens;
          addHour(calDay ? tzHelper.startOfDayMs(calDay) + 12 * HOUR_MS : tsMs, c, est);

          const scopeStr = String(r.scope);
          const taskIdStr = String(r.task_id ?? '');
          const isBackfill = scopeStr === 'shoal_backfill';
          const sid = isBackfill && taskIdStr ? `shoal:${taskIdStr}` : String(r.session_id);
          const isLiveShoalProj = Boolean(isBackfill && effSnap?.liveProjectNames[String(r.project_key)]);

          let row = sessionMap.get(sid);
          if (!row) {
            row = {
              sessionId: sid,
              ...(isBackfill && taskIdStr ? { taskId: taskIdStr } : {}),
              agent: String(r.agent),
              account: String(r.account),
              projectKey: String(r.project_key),
              projectLabel: String(r.project_label),
              projectPrivate: !isLiveShoalProj,
              title: String(r.title),
              models: new Set(),
              firstAt: tsMs,
              lastAt: tsMs,
              source: scopeStr === 'partial_t3' ? 'partial' : isBackfill ? 'shoal_backfill' : 'external',
              completeness: String(r.completeness) === 'partial' ? 'partial' : 'exact',
              c: zeroCounts(),
              costUsd: 0,
              hasPriced: false,
            };
            sessionMap.set(sid, row);
          }
          if (model) row.models.add(model);
          row.firstAt = Math.min(row.firstAt, tsMs);
          row.lastAt = Math.max(row.lastAt, tsMs);
          if (String(r.completeness) === 'partial') row.completeness = 'partial';
          add(row.c, c);
          if (est.costUsd !== null) { row.costUsd += est.costUsd; row.hasPriced = true; }
        }
      });
    }

    const allSessions: UsageDaySessionRow[] = [...sessionMap.values()]
      .sort((a, b) => usageTotal(b.c) - usageTotal(a.c))
      .map((s) => ({
        sessionId: s.sessionId,
        ...(s.taskId ? { taskId: s.taskId } : {}),
        agent: s.agent,
        account: s.account,
        projectKey: s.projectKey,
        projectLabel: s.projectLabel,
        projectPrivate: s.projectPrivate,
        title: s.title,
        models: [...s.models],
        firstAt: s.firstAt,
        lastAt: s.lastAt,
        source: s.source,
        completeness: s.completeness,
        ...s.c,
        costUsd: s.hasPriced ? s.costUsd : null,
      }));

    const startIdx = (page - 1) * pageSize;
    const pagedSessions = allSessions.slice(startIdx, startIdx + pageSize);

    const hours = Array.from({ length: 24 }, (_, h) => {
      const hr = hourMap.get(h);
      if (!hr) return { t: fromMs + h * HOUR_MS, hour: h, ...zeroCounts(), costUsd: null };
      const { hasPriced: hp, costUsd, ...rest } = hr;
      return { ...rest, costUsd: hp ? costUsd : null };
    });

    return {
      day: params.day,
      tz,
      scope: params.scope,
      total,
      costUsd: hasPriced ? totalCost : null,
      pricedTokens: totalPriced,
      sessionCount: allSessions.length,
      page,
      pageSize,
      hasMore: startIdx + pageSize < allSessions.length,
      hours,
      sessions: pagedSessions,
    };
  }

  /** Graceful shutdown: flush WAL cleanly and close SQLite connection. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      this.db.exec('PRAGMA journal_mode = DELETE;');
    } catch {
      // ignore if already closed or readonly
    }
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }
}

function add(a: UsageCounts, b: UsageCounts): void {
  addCounts(a, b);
}
