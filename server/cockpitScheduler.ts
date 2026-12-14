import fs from 'node:fs';
import path from 'node:path';
import type { CockpitScheduleMissedView, CockpitScheduleView } from '../shared/protocol.ts';
import type { CockpitScheduleConfig, LoadedCockpitConfig } from './cockpitConfig.ts';
import { atomicWriteJsonFile } from './cockpitLock.ts';
import type { OrphanedSlotClaim } from './cockpitRuns.ts';

interface PersistedScheduleCursor {
  lastTickAt: number;
  lastEvaluatedSlotKey?: string;
  lastRunId?: string;
  recordedMissedSlotKeys: string[];
  missed: CockpitScheduleMissedView | null;
}

interface SchedulerDiskState {
  version: 1;
  schedules: Record<string, PersistedScheduleCursor>;
}

const MAX_RECORDED_MISSED_KEYS = 64;
const MAX_SCAN_MINUTES = 14 * 24 * 60; // cap scan to 14 days on huge sleep jumps

// ---- Zero-dependency 5-field Cron parser ----

export interface ParsedCron {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
}

function parseCronField(expr: string, min: number, max: number, mapSevenToZero = false): { set: Set<number>; wildcard: boolean } {
  const trimmed = expr.trim();
  if (!trimmed) throw new Error('空 Cron 字段');
  const set = new Set<number>();
  const wildcard = trimmed === '*';

  for (const part of trimmed.split(',')) {
    const seg = part.trim();
    if (!seg) throw new Error(`无效 Cron 片段：${expr}`);
    const [rangeRaw, stepRaw] = seg.split('/');
    const step = stepRaw !== undefined ? Number(stepRaw) : 1;
    if (!Number.isInteger(step) || step <= 0) throw new Error(`无效 Cron 步长：${seg}`);

    let start: number;
    let end: number;
    if (rangeRaw === '*') {
      start = min;
      end = max;
    } else if (rangeRaw.includes('-')) {
      const [aStr, bStr] = rangeRaw.split('-');
      start = Number(aStr);
      end = Number(bStr);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start > end) {
        throw new Error(`无效 Cron 范围：${seg}`);
      }
    } else {
      start = Number(rangeRaw);
      end = stepRaw !== undefined ? max : start;
      if (!Number.isInteger(start)) throw new Error(`无效 Cron 数值：${seg}`);
    }

    for (let v = start; v <= end; v += step) {
      const norm = mapSevenToZero && v === 7 ? 0 : v;
      if (norm < min || norm > max) throw new Error(`Cron 数值越界：${v}`);
      set.add(norm);
    }
  }
  if (set.size === 0) throw new Error(`Cron 字段无匹配值：${expr}`);
  return { set, wildcard };
}

export function parseCronExpression(expr: string): ParsedCron {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`Cron 必须为 5 段：${expr}`);
  const m = parseCronField(parts[0], 0, 59);
  const h = parseCronField(parts[1], 0, 23);
  const dom = parseCronField(parts[2], 1, 31);
  const mon = parseCronField(parts[3], 1, 12);
  const dow = parseCronField(parts[4], 0, 7, true);
  return {
    minutes: m.set,
    hours: h.set,
    daysOfMonth: dom.set,
    months: mon.set,
    daysOfWeek: dow.set,
    domWildcard: dom.wildcard,
    dowWildcard: dow.wildcard,
  };
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number; // 0=Sun..6=Sat
  slotIso: string; // YYYY-MM-DDTHH:mm
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function getZonedFormatter(tz: string): Intl.DateTimeFormat {
  let fmt = fmtCache.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hourCycle: 'h23',
    });
    fmtCache.set(tz, fmt);
  }
  return fmt;
}

export function getZonedParts(ms: number, timezone: string): ZonedParts {
  const parts = getZonedFormatter(timezone).formatToParts(new Date(ms));
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let weekday = 0;
  for (const p of parts) {
    if (p.type === 'year') year = Number(p.value);
    else if (p.type === 'month') month = Number(p.value);
    else if (p.type === 'day') day = Number(p.value);
    else if (p.type === 'hour') hour = Number(p.value) % 24;
    else if (p.type === 'minute') minute = Number(p.value);
    else if (p.type === 'weekday') weekday = WEEKDAY_MAP[p.value] ?? 0;
  }
  const pad2 = (n: number) => String(n).padStart(2, '0');
  return {
    year,
    month,
    day,
    hour,
    minute,
    weekday,
    slotIso: `${year}-${pad2(month)}-${pad2(day)}T${pad2(hour)}:${pad2(minute)}`,
  };
}

export function matchesCron(parsed: ParsedCron, zp: ZonedParts): boolean {
  if (!parsed.minutes.has(zp.minute)) return false;
  if (!parsed.hours.has(zp.hour)) return false;
  if (!parsed.months.has(zp.month)) return false;
  const domMatch = parsed.daysOfMonth.has(zp.day);
  const dowMatch = parsed.daysOfWeek.has(zp.weekday);
  if (parsed.domWildcard && parsed.dowWildcard) return true;
  if (parsed.domWildcard) return dowMatch;
  if (parsed.dowWildcard) return domMatch;
  return domMatch || dowMatch;
}

export function findCronSlotsBetween(
  parsed: ParsedCron,
  afterMs: number,
  upToMs: number,
  timezone: string,
): Array<{ slotAt: number; slotIso: string }> {
  if (upToMs <= afterMs) return [];
  // Minute boundaries strictly greater than floor(afterMs) and <= floor(upToMs)
  const firstMin = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
  const lastMin = Math.floor(upToMs / 60_000) * 60_000;
  if (firstMin > lastMin) return [];

  const totalMinutes = Math.floor((lastMin - firstMin) / 60_000) + 1;
  const startMin = totalMinutes > MAX_SCAN_MINUTES ? lastMin - (MAX_SCAN_MINUTES - 1) * 60_000 : firstMin;

  const out: Array<{ slotAt: number; slotIso: string }> = [];
  for (let t = startMin; t <= lastMin; t += 60_000) {
    const zp = getZonedParts(t, timezone);
    if (matchesCron(parsed, zp)) {
      out.push({ slotAt: t, slotIso: zp.slotIso });
    }
  }
  return out;
}

// ---- Deterministic misfire=skip Scheduler ----

export interface CockpitSchedulerOptions {
  stateDir: string;
  getConfig: () => LoadedCockpitConfig;
  hasValidSlotClaim: (slotKey: string) => boolean;
  isGlobalSlotBusy: () => boolean;
  onTriggerSlot: (schedule: CockpitScheduleConfig, slotKey: string, slotAt: number) => { runId: string } | null;
  now?: () => number;
  onChange?: () => void;
}

export class CockpitScheduler {
  private readonly stateFile: string;
  private readonly getConfig: () => LoadedCockpitConfig;
  private readonly hasValidSlotClaim: (slotKey: string) => boolean;
  private readonly isGlobalSlotBusy: () => boolean;
  private readonly onTriggerSlot: (schedule: CockpitScheduleConfig, slotKey: string, slotAt: number) => { runId: string } | null;
  private readonly now: () => number;
  private readonly onChange: () => void;

  private readonly cursors = new Map<string, PersistedScheduleCursor>();
  private readonly parsedCronCache = new Map<string, ParsedCron>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: CockpitSchedulerOptions) {
    this.stateFile = path.join(opts.stateDir, 'cockpit', 'scheduler-state.json');
    this.getConfig = opts.getConfig;
    this.hasValidSlotClaim = opts.hasValidSlotClaim;
    this.isGlobalSlotBusy = opts.isGlobalSlotBusy;
    this.onTriggerSlot = opts.onTriggerSlot;
    this.now = opts.now ?? (() => Date.now());
    this.onChange = opts.onChange ?? (() => {});
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')) as SchedulerDiskState;
      if (raw && raw.version === 1 && raw.schedules && typeof raw.schedules === 'object') {
        for (const [id, cur] of Object.entries(raw.schedules)) {
          if (!cur || typeof cur.lastTickAt !== 'number') continue;
          this.cursors.set(id, {
            lastTickAt: cur.lastTickAt,
            ...(cur.lastEvaluatedSlotKey ? { lastEvaluatedSlotKey: cur.lastEvaluatedSlotKey } : {}),
            ...(cur.lastRunId ? { lastRunId: cur.lastRunId } : {}),
            recordedMissedSlotKeys: Array.isArray(cur.recordedMissedSlotKeys)
              ? cur.recordedMissedSlotKeys.filter((x): x is string => typeof x === 'string').slice(-MAX_RECORDED_MISSED_KEYS)
              : [],
            missed: cur.missed ?? null,
          });
        }
      }
    } catch { /* missing or corrupt: start fresh */ }
  }

  private persist(): void {
    const schedules: Record<string, PersistedScheduleCursor> = {};
    for (const [id, cur] of this.cursors) {
      schedules[id] = cur;
    }
    try {
      atomicWriteJsonFile(this.stateFile, { version: 1, schedules } satisfies SchedulerDiskState);
    } catch (e) {
      console.warn('[cockpit-scheduler] 保存游标失败：', (e as Error).message);
    }
  }

  private getParsedCron(expr: string): ParsedCron | null {
    let p = this.parsedCronCache.get(expr);
    if (!p) {
      try {
        p = parseCronExpression(expr);
        this.parsedCronCache.set(expr, p);
      } catch {
        return null;
      }
    }
    return p;
  }

  private ensureCursor(scheduleId: string, initNow: number): PersistedScheduleCursor {
    let cur = this.cursors.get(scheduleId);
    if (!cur) {
      cur = {
        lastTickAt: initNow,
        recordedMissedSlotKeys: [],
        missed: null,
      };
      this.cursors.set(scheduleId, cur);
    }
    return cur;
  }

  private recordMissedSlots(
    cur: PersistedScheduleCursor,
    slots: Array<{ slotKey: string; slotAt: number }>,
    reason: 'misfire' | 'runner-busy',
    detectedAt: number,
  ): boolean {
    const fresh = slots.filter(s => !cur.recordedMissedSlotKeys.includes(s.slotKey));
    if (fresh.length === 0) return false;
    for (const s of fresh) {
      cur.recordedMissedSlotKeys.push(s.slotKey);
    }
    if (cur.recordedMissedSlotKeys.length > MAX_RECORDED_MISSED_KEYS) {
      cur.recordedMissedSlotKeys = cur.recordedMissedSlotKeys.slice(-MAX_RECORDED_MISSED_KEYS);
    }
    const latest = fresh[fresh.length - 1];
    const prevCount = cur.missed && !cur.missed.dismissed ? cur.missed.missedCount : 0;
    cur.missed = {
      latestSlotAt: latest.slotAt,
      latestSlotKey: latest.slotKey,
      missedCount: prevCount + fresh.length,
      detectedAt,
      reason,
      dismissed: false,
    };
    return true;
  }

  /** Reconciles orphaned schedule slot claims detected during startup crash recovery. */
  applyOrphanedClaims(orphaned: readonly OrphanedSlotClaim[]): void {
    if (orphaned.length === 0) return;
    const curNow = this.now();
    let changed = false;
    for (const item of orphaned) {
      const cur = this.ensureCursor(item.scheduleId, curNow);
      if (this.recordMissedSlots(cur, [{ slotKey: item.slotKey, slotAt: item.slotAt }], 'misfire', curNow)) {
        changed = true;
      }
    }
    if (changed) {
      this.persist();
      this.onChange();
    }
  }

  start(intervalMs = 15_000): void {
    if (this.timer) return;
    // Initialize cursors for newly added schedules without backfilling past slots
    const curNow = this.now();
    const cfg = this.getConfig();
    let inited = false;
    for (const sched of cfg.schedules) {
      if (!this.cursors.has(sched.id)) {
        this.ensureCursor(sched.id, curNow);
        inited = true;
      }
    }
    if (inited) this.persist();
    this.timer = setInterval(() => this.tick(), intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Evaluates all enabled schedules at `nowOverride ?? this.now()`. Safe to call deterministically in tests. */
  tick(nowOverride?: number): { triggered: Array<{ scheduleId: string; slotKey: string; runId: string }> } {
    const curNow = nowOverride ?? this.now();
    const cfg = this.getConfig();
    const triggered: Array<{ scheduleId: string; slotKey: string; runId: string }> = [];
    let dirty = false;

    for (const sched of cfg.schedules) {
      if (!sched.enabled) continue;
      const parsed = this.getParsedCron(sched.cron);
      if (!parsed) continue;

      const hadCursor = this.cursors.has(sched.id);
      const cur = this.ensureCursor(sched.id, curNow);
      if (!hadCursor) {
        dirty = true;
        continue;
      }
      if (curNow <= cur.lastTickAt) continue;

      const elapsedMs = curNow - cur.lastTickAt;
      const graceMs = sched.graceWindowSec * 1000;
      const sleepJumpThresholdMs = Math.max(graceMs * 2, 120_000);
      const rawSlots = findCronSlotsBetween(parsed, cur.lastTickAt, curNow, cfg.timezone);

      // Always check existing persisted claims FIRST across ALL branches to avoid re-counting claimed slots as missed!
      const unclaimedSlots = rawSlots
        .map(s => ({ slotAt: s.slotAt, slotKey: `${sched.id}:${s.slotIso}` }))
        .filter(s => s.slotKey !== cur.lastEvaluatedSlotKey && !this.hasValidSlotClaim(s.slotKey));

      if (unclaimedSlots.length > 0) {
        // Branch 1: Sleep jump or multiple crossed slots -> misfire=skip (NEVER burst-run!)
        if (elapsedMs > sleepJumpThresholdMs || unclaimedSlots.length > 1) {
          this.recordMissedSlots(cur, unclaimedSlots, 'misfire', curNow);
          cur.lastEvaluatedSlotKey = unclaimedSlots[unclaimedSlots.length - 1].slotKey;
          dirty = true;
        } else {
          // Single unclaimed slot
          const only = unclaimedSlots[0];
          // Branch 2: On-time within grace window
          if (curNow - only.slotAt <= graceMs) {
            if (this.isGlobalSlotBusy()) {
              this.recordMissedSlots(cur, [only], 'runner-busy', curNow);
              cur.lastEvaluatedSlotKey = only.slotKey;
              dirty = true;
            } else {
              const res = this.onTriggerSlot(sched, only.slotKey, only.slotAt);
              cur.lastEvaluatedSlotKey = only.slotKey;
              if (res) {
                cur.lastRunId = res.runId;
                triggered.push({ scheduleId: sched.id, slotKey: only.slotKey, runId: res.runId });
              } else {
                this.recordMissedSlots(cur, [only], 'runner-busy', curNow);
              }
              dirty = true;
            }
          } else {
            // Branch 3: Single slot past grace window -> misfire (never silently dropped)
            this.recordMissedSlots(cur, [only], 'misfire', curNow);
            cur.lastEvaluatedSlotKey = only.slotKey;
            dirty = true;
          }
        }
      }

      if (curNow !== cur.lastTickAt) {
        cur.lastTickAt = curNow;
        dirty = true;
      }
    }

    if (dirty) {
      this.persist();
      this.onChange();
    }
    return { triggered };
  }

  getMissed(scheduleId: string): CockpitScheduleMissedView | null {
    const m = this.cursors.get(scheduleId)?.missed;
    if (!m || m.dismissed) return null;
    return { ...m };
  }

  clearMissed(scheduleId: string, runId?: string): void {
    const cur = this.cursors.get(scheduleId);
    if (!cur) return;
    cur.missed = null;
    if (runId) cur.lastRunId = runId;
    this.persist();
    this.onChange();
  }

  dismissMissed(scheduleId: string): boolean {
    const cur = this.cursors.get(scheduleId);
    if (!cur || !cur.missed) return false;
    cur.missed = { ...cur.missed, dismissed: true };
    this.persist();
    this.onChange();
    return true;
  }

  listScheduleViews(): CockpitScheduleView[] {
    const cfg = this.getConfig();
    return cfg.schedules.map(sched => {
      const pb = cfg.playbooksById.get(sched.playbookId);
      const cur = this.cursors.get(sched.id);
      const missed = cur?.missed && !cur.missed.dismissed ? { ...cur.missed } : null;
      return {
        id: sched.id,
        name: sched.name,
        cron: sched.cron,
        playbookId: sched.playbookId,
        playbookName: pb?.name ?? sched.playbookId,
        groupId: pb?.groupId ?? 'ungrouped',
        enabled: sched.enabled,
        misfirePolicy: 'skip',
        graceWindowSec: sched.graceWindowSec,
        ...(cur?.lastEvaluatedSlotKey ? { lastSlotKey: cur.lastEvaluatedSlotKey } : {}),
        ...(cur?.lastRunId ? { lastRunId: cur.lastRunId } : {}),
        missed,
      };
    });
  }
}
