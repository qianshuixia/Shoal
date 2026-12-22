import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { piQuotaBucketForModel, type AgentKind, type QuotaInfo, type QuotaWindow, type SessionContext } from '../shared/protocol.ts';

export interface LimitHit { message: string; resetsAt: number | null }

const TAIL_BYTES = 256 * 1024;
const LIMIT_TEXT = /hit your .*limit/i;
const PI_LIMIT_RE = /\b(?:429|rate[_ -]?limit(?:ed)?|too many requests|billing[_ -]?error|insufficient[_ -]?quota|quota[_ -]?exceeded|resource_exhausted|usage limit|exceeded your current quota)\b/i;

function parseResetTimestamp(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
    return v > 1e12 ? v : v * 1000;
  }
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return n > 1e12 ? n : n * 1000;
    const ms = Date.parse(v);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return null;
}

// Whether a hook means the session ran out of quota.
export function detectLimit(agent: AgentKind, event: string, payload: Record<string, unknown>): LimitHit | null {
  const last = typeof payload.last_assistant_message === 'string' ? payload.last_assistant_message.trim() : '';
  if (agent === 'pi') {
    const err = typeof payload.error === 'string' ? payload.error.trim() : '';
    const resetsAt = parseResetTimestamp(payload.resets_at);
    if (event === 'StopFailure') {
      const combined = [err, last].filter(Boolean).join(' ');
      if (!PI_LIMIT_RE.test(combined) && !LIMIT_TEXT.test(combined)) return null;
      return { message: last || err || 'Pi API 触发限流或配额不足', resetsAt };
    }
    if (event === 'Stop') {
      const combined = [err, last].filter(Boolean).join(' ');
      if (LIMIT_TEXT.test(combined) || (err && PI_LIMIT_RE.test(err))) {
        return { message: last || err, resetsAt };
      }
    }
    return null;
  }
  if (agent !== 'claude' && agent !== 'fake') return null;
  if (event === 'StopFailure') {
    const err = payload.error;
    if (err !== 'rate_limit' && err !== 'billing_error') return null;
    return { message: last || `API 返回 ${err}`, resetsAt: null };
  }
  if (event === 'Stop' && LIMIT_TEXT.test(last)) return { message: last, resetsAt: null };
  return null;
}

// Last TAIL_BYTES of a file as text; throws when it cannot be read.
function readTail(file: string): string {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, TAIL_BYTES);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    return buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

// Reset time (ms epoch) from the last API error line of a claude transcript; null when not found. Never throws.
export function readResetsAt(transcriptPath: string): number | null {
  try {
    const lines = readTail(transcriptPath).split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"apiErrorParams"')) continue;
      try {
        const secs = JSON.parse(lines[i])?.apiErrorParams?.rate_limit_info?.resetsAt;
        if (typeof secs === 'number' && Number.isFinite(secs)) return secs * 1000;
      } catch { /* cut first line of the tail */ }
    }
  } catch { /* missing or unreadable */ }
  return null;
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const pct = (n: number) => Math.min(100, Math.max(0, n));

export function inferWindowMinutes(label: string): number | undefined {
  const m = /(?:^|\s)(\d+)([hdm])$/i.exec(label.trim());
  if (!m) return undefined;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  const unit = m[2].toLowerCase();
  if (unit === 'm') return n;
  if (unit === 'h') return n * 60;
  return n * 1440;
}

// Known context window sizes when a CLI transcript does not report model_context_window explicitly.
export function inferContextWindowSize(model: string | undefined, agent: AgentKind): number {
  const m = (model ?? '').toLowerCase();
  if (agent === 'agy' || /gemini/.test(m)) return 1_048_576;
  if (/\b1m\b|1000k|\[1m\]/.test(m)) return 1_000_000;
  if (agent === 'claude' || /claude|opus|sonnet|haiku/.test(m)) {
    if (/(?:opus|sonnet)-4[-.]6|4\.6/.test(m)) return 1_000_000;
    return 200_000;
  }
  if (agent === 'codex' || /codex|gpt-5/.test(m)) return 400_000;
  return 200_000;
}

// Claude's status line `rate_limits` ({ five_hour?, seven_day?, seven_day_sonnet?, seven_day_opus?, ... }, resets_at in unix seconds).
export function parseClaudeRateLimits(rl: unknown): QuotaWindow[] {
  const out: QuotaWindow[] = [];
  if (!rl || typeof rl !== 'object' || Array.isArray(rl)) return out;
  const obj = rl as Record<string, unknown>;
  const known: [string, string, number, string, string, boolean][] = [
    ['five_hour', '5h', 300, 'claude', 'Claude', true],
    ['seven_day', '7d', 10080, 'claude', 'Claude', true],
    ['seven_day_sonnet', '7d', 10080, 'sonnet', 'Sonnet', false],
    ['seven_day_opus', '7d', 10080, 'opus', 'Opus', false],
    ['five_hour_sonnet', '5h', 300, 'sonnet', 'Sonnet', false],
    ['five_hour_opus', '5h', 300, 'opus', 'Opus', false],
  ];
  for (const [key, label, windowMinutes, pool, poolLabel, primary] of known) {
    const w = obj[key] as Record<string, unknown> | null | undefined;
    if (w && isNum(w.used_percentage) && isNum(w.resets_at)) {
      out.push({ label, usedPercent: pct(w.used_percentage), resetsAt: w.resets_at * 1000, windowMinutes, pool, poolLabel, primary });
    }
  }
  return out;
}

function headerNum(headers: Record<string, unknown>, key: string): number | null {
  const v = headers[key];
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

export interface PiProviderRateLimits {
  targetAgent: AgentKind;
  windows: QuotaWindow[];
  plan?: string;
}

// Parses live HTTP rate-limit headers forwarded by hooks/pi-extension.mjs (`after_provider_response`).
// Supports Anthropic unified rate-limit headers and OpenAI/Codex rate-limit headers.
export function parsePiProviderRateLimits(payload: Record<string, unknown> | null | undefined, now = Date.now()): PiProviderRateLimits | null {
  if (!payload || typeof payload !== 'object') return null;
  const rawHeaders = (payload.provider_rate_limits && typeof payload.provider_rate_limits === 'object' && !Array.isArray(payload.provider_rate_limits))
    ? payload.provider_rate_limits as Record<string, unknown>
    : null;
  const model = typeof payload.model === 'string' ? payload.model : undefined;
  const mappedBucket = piQuotaBucketForModel(model);

  if (rawHeaders) {
    const h: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rawHeaders)) h[k.toLowerCase()] = v;

    // 1. Anthropic unified headers (`anthropic-ratelimit-unified-*`)
    const anthropicWindows: QuotaWindow[] = [];
    const a5u = headerNum(h, 'anthropic-ratelimit-unified-5h-utilization');
    const a5r = parseResetTimestamp(h['anthropic-ratelimit-unified-5h-reset']);
    if (a5u !== null && a5r !== null) {
      anthropicWindows.push({
        label: '5h',
        usedPercent: pct(a5u <= 1 ? a5u * 100 : a5u),
        resetsAt: a5r,
        windowMinutes: 300,
        pool: 'claude',
        poolLabel: 'Claude',
        primary: true,
      });
    }
    const a7u = headerNum(h, 'anthropic-ratelimit-unified-7d-utilization');
    const a7r = parseResetTimestamp(h['anthropic-ratelimit-unified-7d-reset']);
    if (a7u !== null && a7r !== null) {
      anthropicWindows.push({
        label: '7d',
        usedPercent: pct(a7u <= 1 ? a7u * 100 : a7u),
        resetsAt: a7r,
        windowMinutes: 10080,
        pool: 'claude',
        poolLabel: 'Claude',
        primary: true,
      });
    }
    const aSonnetU = headerNum(h, 'anthropic-ratelimit-unified-sonnet-7d-utilization');
    const aSonnetR = parseResetTimestamp(h['anthropic-ratelimit-unified-sonnet-7d-reset']);
    if (aSonnetU !== null && aSonnetR !== null) {
      anthropicWindows.push({
        label: '7d',
        usedPercent: pct(aSonnetU <= 1 ? aSonnetU * 100 : aSonnetU),
        resetsAt: aSonnetR,
        windowMinutes: 10080,
        pool: 'sonnet',
        poolLabel: 'Sonnet',
        primary: false,
      });
    }
    if (anthropicWindows.length > 0) {
      return { targetAgent: mappedBucket ?? 'claude', windows: anthropicWindows };
    }

    // 2. OpenAI / Codex headers (`x-codex-*`)
    const codexWindows: QuotaWindow[] = [];
    const addCodexHeaderWindow = (prefix: string) => {
      const used = headerNum(h, `${prefix}-used-percent`);
      const resetAt = parseResetTimestamp(h[`${prefix}-reset-at`]);
      if (used === null || resetAt === null) return;
      const mins = headerNum(h, `${prefix}-window-minutes`);
      const label = mins !== null ? (mins >= 10080 ? '7d' : mins >= 1440 ? `${Math.round(mins / 1440)}d` : `${Math.max(1, Math.round(mins / 60))}h`) : (prefix.includes('primary') ? '5h' : '7d');
      codexWindows.push({
        label,
        usedPercent: pct(used),
        resetsAt: resetAt,
        windowMinutes: mins ?? (label === '5h' ? 300 : 10080),
        pool: 'codex',
        poolLabel: 'Codex',
        primary: true,
      });
    };
    addCodexHeaderWindow('x-codex-primary');
    addCodexHeaderWindow('x-codex-secondary');
    if (codexWindows.length > 0) {
      const plan = typeof h['x-codex-plan-type'] === 'string' && h['x-codex-plan-type'].trim()
        ? h['x-codex-plan-type'].trim()
        : undefined;
      return { targetAgent: mappedBucket ?? 'codex', windows: codexWindows, ...(plan ? { plan } : {}) };
    }
  }

  // Fallback: standard `rate_limits` object (same shape as Claude)
  const rlWindows = parseClaudeRateLimits(payload.rate_limits);
  if (rlWindows.length > 0) {
    return { targetAgent: mappedBucket ?? 'pi', windows: rlWindows };
  }
  const agyWindows = payload.quota ? parseAgyQuota(payload.quota, now) : [];
  if (agyWindows.length > 0) {
    return { targetAgent: mappedBucket ?? 'agy', windows: agyWindows, plan: 'Google' };
  }
  return null;
}

interface AgyBucketMeta {
  label: string;
  windowMinutes: number;
  pool: string;
  poolLabel: string;
  primary: boolean;
  rank: number;
  fallbackMs: number;
}

function parseWindowUnit(raw: string): { label: string; minutes: number; subRank: number } | null {
  if (raw === '5h' || raw === '5hr' || raw === 'five_hour') return { label: '5h', minutes: 300, subRank: 0 };
  if (raw === 'daily' || raw === '1d' || raw === '24h') return { label: '1d', minutes: 1440, subRank: 1 };
  if (raw === 'weekly' || raw === '7d' || raw === 'seven_day') return { label: '7d', minutes: 10080, subRank: 2 };
  return null;
}

function agyPoolInfo(prefix: string): { pool: string; poolLabel: string; primary: boolean; baseRank: number } {
  const p = prefix.toLowerCase();
  if (p === 'gemini' || !p) return { pool: 'gemini', poolLabel: 'Gemini', primary: true, baseRank: 0 };
  if (p === '3p' || p === 'shared' || p === 'third_party' || p === 'thirdparty') {
    return { pool: '3p', poolLabel: 'Claude & GPT 共享', primary: false, baseRank: 10 };
  }
  if (p === 'claude') return { pool: 'claude', poolLabel: 'Claude', primary: false, baseRank: 20 };
  if (p === 'gpt' || p === 'openai') return { pool: 'gpt', poolLabel: 'GPT', primary: false, baseRank: 30 };
  if (p === 'image' || p === 'imagen') return { pool: 'image', poolLabel: '生图模型', primary: false, baseRank: 35 };
  return { pool: p, poolLabel: p.toUpperCase(), primary: false, baseRank: 40 };
}

function agyBucketMeta(key: string): AgyBucketMeta | null {
  const raw = key.trim().toLowerCase();
  if (!raw) return null;
  if (raw === 'gemini') {
    return { label: '配额', windowMinutes: 300, pool: 'gemini', poolLabel: 'Gemini', primary: true, rank: 2.5, fallbackMs: 5 * 3_600_000 };
  }
  const direct = parseWindowUnit(raw);
  if (direct) {
    return {
      label: direct.label,
      windowMinutes: direct.minutes,
      pool: 'gemini',
      poolLabel: 'Gemini',
      primary: true,
      rank: direct.subRank,
      fallbackMs: direct.minutes * 60_000,
    };
  }
  const m = /^([a-z0-9]+)[-_]+(.+)$/.exec(raw);
  if (m) {
    const [, prefix, rest] = m;
    const poolInfo = agyPoolInfo(prefix);
    const unit = parseWindowUnit(rest);
    if (unit) {
      return {
        label: unit.label,
        windowMinutes: unit.minutes,
        pool: poolInfo.pool,
        poolLabel: poolInfo.poolLabel,
        primary: poolInfo.primary,
        rank: poolInfo.baseRank + unit.subRank,
        fallbackMs: unit.minutes * 60_000,
      };
    }
    // Nested sub-pool like gemini-pro-5h
    const sub = /^([a-z0-9]+)[-_]+(5h|5hr|five_hour|daily|1d|24h|weekly|7d|seven_day)$/.exec(rest);
    if (sub) {
      const inner = parseWindowUnit(sub[2])!;
      return {
        label: `${sub[1]} ${inner.label}`,
        windowMinutes: inner.minutes,
        pool: `${poolInfo.pool}-${sub[1]}`,
        poolLabel: `${poolInfo.poolLabel} ${sub[1]}`,
        primary: poolInfo.primary,
        rank: poolInfo.baseRank + inner.subRank + 0.5,
        fallbackMs: inner.minutes * 60_000,
      };
    }
    return {
      label: rest.replace(/[-_]+/g, ' '),
      windowMinutes: 300,
      pool: poolInfo.pool,
      poolLabel: poolInfo.poolLabel,
      primary: poolInfo.primary,
      rank: poolInfo.baseRank + 3,
      fallbackMs: 5 * 3_600_000,
    };
  }
  return {
    label: raw.replace(/[-_]+/g, ' '),
    windowMinutes: 300,
    pool: 'other',
    poolLabel: '其他',
    primary: false,
    rank: 50,
    fallbackMs: 5 * 3_600_000,
  };
}

// Antigravity's status line `quota` ({ 'gemini-5h'?, 'gemini-weekly'?, '3p-5h'?, '3p-weekly'?, ... }) as windows.
// Keeps both the primary Gemini pool and secondary shared/3p pools so Popover / Dashboard / Inspector can show every pool.
// Note: StatusLineQuotaBucket in agy's Go struct marks `remaining_fraction`, `reset_time` and `reset_in_seconds` as
// `omitempty`: 0.0 remaining is omitted when depleted (reset still present -> 100% used), while an untouched bucket
// (`remaining_fraction: 1`) may omit both reset fields before the rolling window starts ticking.
export function parseAgyQuota(quota: unknown, now = Date.now()): QuotaWindow[] {
  if (!quota || typeof quota !== 'object' || Array.isArray(quota)) return [];
  const entries = Object.entries(quota as Record<string, unknown>).filter(
    ([, v]) => !!v && typeof v === 'object' && !Array.isArray(v),
  ) as [string, Record<string, unknown>][];
  if (!entries.length) return [];
  const hasGemini = entries.some(([k]) => /^gemini(?:[-_]|$)/i.test(k.trim()));
  const ranked: { window: QuotaWindow; rank: number }[] = [];
  for (const [key, b] of entries) {
    const meta = agyBucketMeta(key);
    if (!meta) continue;
    let resetsAt: number | null = null;
    if (typeof b.reset_time === 'string' && b.reset_time) {
      const t = Date.parse(b.reset_time);
      if (Number.isFinite(t)) resetsAt = t;
    }
    if (resetsAt === null && isNum(b.reset_in_seconds) && b.reset_in_seconds > 0) {
      resetsAt = now + b.reset_in_seconds * 1000;
    }
    let usedPercent: number | null = null;
    if (isNum(b.remaining_fraction)) {
      usedPercent = pct(Math.round((1 - b.remaining_fraction) * 10_000) / 100);
    } else if (isNum(b.used_percentage)) {
      usedPercent = pct(b.used_percentage);
    } else if (resetsAt !== null && b.remaining_fraction === undefined && b.used_percentage === undefined) {
      usedPercent = 100;
    }
    if (usedPercent === null) continue;
    if (resetsAt === null && b.reset_time === undefined && b.reset_in_seconds === undefined) {
      resetsAt = now + meta.fallbackMs;
    }
    if (resetsAt === null) continue;
    ranked.push({
      window: {
        label: meta.label,
        usedPercent,
        resetsAt,
        windowMinutes: meta.windowMinutes,
        pool: meta.pool,
        poolLabel: meta.poolLabel,
        primary: hasGemini ? meta.primary : true,
      },
      rank: meta.rank,
    });
  }
  return ranked.sort((a, b) => a.rank - b.rank).map(r => r.window);
}

export const AGY_IMAGE_POOL = 'image';
export const AGY_IMAGE_POOL_LABEL = '生图模型';
export const AGY_IMAGE_COOLDOWN_LABEL = '冷却中';

export interface AgyImageQuotaCooldown {
  resetsAt: number; // ms epoch
  observedAt: number; // ms epoch of the 429 log line
}

const AGY_IMAGE_LOG_TAIL_BYTES = 2 * 1024 * 1024;
const AGY_IMAGE_MAX_LOG_AGE_MS = 24 * 3_600_000;
const AGY_IMAGE_MAX_COOLDOWN_MS = 7 * 86_400_000;
const AGY_IMAGE_RESETS_JITTER_MS = 5_000;

// Parses Go-style duration strings such as "1h31m6s", "4h56m2.314832387s", "45m", "1d2h".
export function parseGoDurationMs(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  let totalMs = 0;
  let consumed = 0;
  const re = /(\d+(?:\.\d+)?)(ms|d|h|m|s)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s)) !== null) {
    if (m.index !== consumed) return null;
    consumed = re.lastIndex;
    const n = Number(m[1]);
    if (!Number.isFinite(n) || n < 0) return null;
    const unit = m[2].toLowerCase();
    if (unit === 'd') totalMs += n * 86_400_000;
    else if (unit === 'h') totalMs += n * 3_600_000;
    else if (unit === 'm') totalMs += n * 60_000;
    else if (unit === 's') totalMs += n * 1_000;
    else if (unit === 'ms') totalMs += n;
  }
  if (consumed !== s.length || totalMs <= 0 || totalMs > AGY_IMAGE_MAX_COOLDOWN_MS) return null;
  return totalMs;
}

// Resolves a glog line prefix ("E1203 20:56:18.298594 ...") in local time relative to a reference date (year-rollover safe).
export function parseGlogLineTimestamp(line: string, refDateMs: number): number | null {
  const m = /^[IWEF](\d{2})(\d{2})\s+(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?\s+/.exec(line);
  if (!m) return null;
  const month = Number(m[1]);
  const day = Number(m[2]);
  const hour = Number(m[3]);
  const minute = Number(m[4]);
  const second = Number(m[5]);
  const frac = m[6] ? Number(m[6].slice(0, 3).padEnd(3, '0')) : 0;
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;
  const refYear = new Date(refDateMs).getFullYear();
  let bestTs: number | null = null;
  let bestDiff = Infinity;
  for (const year of [refYear - 1, refYear, refYear + 1]) {
    const d = new Date(year, month - 1, day, hour, minute, second, frac);
    if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) continue;
    const ts = d.getTime();
    const diff = Math.abs(ts - refDateMs);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestTs = ts;
    }
  }
  return bestTs;
}

function parseAgyLogFileRefMs(fileName: string, fallbackMs: number): number {
  const m = /^cli-(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})(?:-[^/\\]+)?\.log$/i.exec(fileName);
  if (!m) return fallbackMs;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
  const ts = d.getTime();
  return Number.isFinite(ts) ? Math.max(ts, fallbackMs) : fallbackMs;
}

// Extracts the latest generate_image.go HTTP 429 / RESOURCE_EXHAUSTED cooldown from an Antigravity CLI log text.
export function parseAgyImageQuotaCooldown(text: string, refDateMs = Date.now()): AgyImageQuotaCooldown | null {
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.includes('generate_image.go')) continue;
    if (!/(?:HTTP\s*429|code\s*429|RESOURCE_EXHAUSTED|ResourceExhausted)/i.test(line)) continue;
    const observedAt = parseGlogLineTimestamp(line, refDateMs);
    if (observedAt === null) continue;

    let resetsAt: number | null = null;
    const tsMatch = /quotaResetTimeStamp["']?\s*[:=]\s*["']?(\d{4}-\d{2}-\d{2}T[^"'\s,}]+)/i.exec(line);
    if (tsMatch) {
      const parsedTs = Date.parse(tsMatch[1]);
      if (Number.isFinite(parsedTs) && parsedTs > observedAt && parsedTs - observedAt <= AGY_IMAGE_MAX_COOLDOWN_MS) {
        resetsAt = parsedTs;
      }
    }
    if (resetsAt === null) {
      const delayMatch =
        /reset after\s+([0-9.]+(?:ms|[dhms])(?:[0-9.]+(?:ms|[dhms]))*)/i.exec(line)
        ?? /quotaResetDelay["']?\s*[:=]\s*["']?([0-9.]+(?:ms|[dhms])(?:[0-9.]+(?:ms|[dhms]))*)/i.exec(line);
      if (delayMatch) {
        const delayMs = parseGoDurationMs(delayMatch[1]);
        if (delayMs !== null) resetsAt = Math.round((observedAt + delayMs) / 1000) * 1000;
      }
    }
    if (resetsAt === null) continue;
    return { resetsAt, observedAt };
  }
  return null;
}

const agyImageLogCache = new Map<string, { mtimeMs: number; size: number; cooldown: AgyImageQuotaCooldown | null }>();

function readAgyImageLogCached(file: string, st: fs.Stats): AgyImageQuotaCooldown | null {
  const hit = agyImageLogCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.cooldown;
  let cooldown: AgyImageQuotaCooldown | null = null;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const len = Math.min(st.size, AGY_IMAGE_LOG_TAIL_BYTES);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, st.size - len);
      const refMs = parseAgyLogFileRefMs(path.basename(file), st.mtimeMs);
      cooldown = parseAgyImageQuotaCooldown(buf.toString('utf8'), refMs);
    } finally {
      fs.closeSync(fd);
    }
  } catch { /* vanished or unreadable */ }
  if (agyImageLogCache.size > 128) agyImageLogCache.clear();
  agyImageLogCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, cooldown });
  return cooldown;
}

// Scans recent Antigravity CLI logs (<AGY_CONFIG_DIR>/log/cli-*.log plus any Shoal per-session log dirs)
// for an active image-generation 429 cooldown.
export function readLatestAgyImageQuotaCooldown(
  agyConfigDir = process.env.AGY_CONFIG_DIR ?? path.join(os.homedir(), '.gemini', 'antigravity-cli'),
  now = Date.now(),
  extraLogDirs: readonly string[] = [],
): AgyImageQuotaCooldown | null {
  try {
    const dirs = [path.join(agyConfigDir, 'log'), ...extraLogDirs].filter(Boolean);
    const candidates: { file: string; st: fs.Stats }[] = [];
    for (const logDir of dirs) {
      try {
        if (!fs.existsSync(logDir)) continue;
        for (const ent of fs.readdirSync(logDir, { withFileTypes: true })) {
          if (!ent.isFile() || !/^cli-.*\.log$/i.test(ent.name)) continue;
          const full = path.join(logDir, ent.name);
          try {
            const st = fs.statSync(full);
            if (now - st.mtimeMs <= AGY_IMAGE_MAX_LOG_AGE_MS) {
              candidates.push({ file: full, st });
            }
          } catch { /* vanished */ }
        }
      } catch { /* unreadable dir: isolate so other dirs still scan */ }
    }
    candidates.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs);
    const MAX_FILES_CHECKED = 24;
    let best: AgyImageQuotaCooldown | null = null;
    for (const c of candidates.slice(0, MAX_FILES_CHECKED)) {
      const parsed = readAgyImageLogCached(c.file, c.st);
      if (!parsed || parsed.resetsAt <= now) continue;
      if (!best || parsed.observedAt > best.observedAt || (parsed.observedAt === best.observedAt && parsed.resetsAt > best.resetsAt)) {
        best = parsed;
      }
    }
    return best;
  } catch { /* ignore */ }
  return null;
}

// Merges an active log-derived image cooldown into Antigravity's quota windows without clobbering official image buckets.
export function mergeAgyImageQuotaWindow(
  baseWindows: readonly QuotaWindow[],
  cooldown: AgyImageQuotaCooldown | null,
  prevWindows?: readonly QuotaWindow[],
  now = Date.now(),
): QuotaWindow[] {
  const hasNativeImage = baseWindows.some(w => w.pool === AGY_IMAGE_POOL && w.label !== AGY_IMAGE_COOLDOWN_LABEL);
  if (hasNativeImage) return [...baseWindows];
  const filtered = baseWindows.filter(w => !(w.pool === AGY_IMAGE_POOL && w.label === AGY_IMAGE_COOLDOWN_LABEL));
  if (!cooldown || cooldown.resetsAt <= now) return filtered;
  const prevImage = prevWindows?.find(w => w.pool === AGY_IMAGE_POOL && w.label === AGY_IMAGE_COOLDOWN_LABEL);
  const resetsAt = prevImage && Math.abs(prevImage.resetsAt - cooldown.resetsAt) <= AGY_IMAGE_RESETS_JITTER_MS
    ? prevImage.resetsAt
    : cooldown.resetsAt;
  return [
    ...filtered,
    {
      label: AGY_IMAGE_COOLDOWN_LABEL,
      usedPercent: 100,
      resetsAt,
      pool: AGY_IMAGE_POOL,
      poolLabel: AGY_IMAGE_POOL_LABEL,
      primary: false,
    },
  ];
}

// Window length in minutes as a short label: codex's 300 / 10080 are the 5-hour and weekly windows.
export function windowLabel(minutes: number): string {
  if (minutes === 300) return '5h';
  if (minutes === 10080) return '7d';
  return minutes > 0 && minutes % 1440 === 0 ? `${minutes / 1440}d` : `${minutes}m`;
}

export interface ParsedCodexQuota {
  windows: QuotaWindow[];
  plan?: string;
  observedAt?: number; // ms epoch from the token_count event's own timestamp
}

// The last rate_limits with a non-null primary or secondary in codex rollout text (event_msg token_count lines).
export function parseCodexQuotaInfo(text: string): ParsedCodexQuota | null {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"rate_limits"')) continue;
    let rl: Record<string, unknown> | null | undefined;
    let observedAt: number | undefined;
    try {
      const o = JSON.parse(lines[i]);
      rl = (o?.payload?.rate_limits ?? o?.rate_limits) as Record<string, unknown> | null | undefined;
      if (typeof o?.timestamp === 'string' && o.timestamp) {
        const ts = Date.parse(o.timestamp);
        if (Number.isFinite(ts) && ts > 0) observedAt = ts;
      }
    } catch { continue; /* cut first line of the tail */ }
    if (!rl || typeof rl !== 'object') continue;
    const pool = typeof rl.limit_id === 'string' && rl.limit_id.trim() ? rl.limit_id.trim() : 'codex';
    const poolLabel = typeof rl.limit_name === 'string' && rl.limit_name.trim() ? rl.limit_name.trim() : 'Codex';
    const plan = typeof rl.plan_type === 'string' && rl.plan_type.trim() ? rl.plan_type.trim() : undefined;
    const windows: QuotaWindow[] = [];
    for (const key of ['primary', 'secondary']) {
      const w = rl[key] as Record<string, unknown> | null | undefined;
      if (w && isNum(w.used_percent) && isNum(w.window_minutes) && isNum(w.resets_at)) {
        windows.push({
          label: windowLabel(w.window_minutes),
          usedPercent: pct(w.used_percent),
          resetsAt: w.resets_at * 1000,
          windowMinutes: w.window_minutes,
          pool,
          poolLabel,
          primary: true,
        });
      }
    }
    if (windows.length) return { windows, ...(plan ? { plan } : {}), ...(observedAt !== undefined ? { observedAt } : {}) };
  }
  return null;
}

export function parseCodexRateLimits(text: string): QuotaWindow[] | null {
  return parseCodexQuotaInfo(text)?.windows ?? null;
}

// Quota windows + plan from the tail of a codex rollout file; null when missing, unreadable or without data. Never throws.
export function readCodexQuotaInfo(transcriptPath: string): ParsedCodexQuota | null {
  try {
    return parseCodexQuotaInfo(readTail(transcriptPath));
  } catch {
    return null;
  }
}

export function readCodexQuota(transcriptPath: string): QuotaWindow[] | null {
  return readCodexQuotaInfo(transcriptPath)?.windows ?? null;
}

const DISK_QUOTA_CACHE_MAX = 64;
const diskQuotaCache = new Map<string, ParsedCodexQuota | null>();

function readCodexQuotaInfoCached(file: string, st: fs.Stats): ParsedCodexQuota | null {
  const key = `${file}|${st.ino}|${st.mtimeMs}|${st.ctimeMs}|${st.size}`;
  if (diskQuotaCache.has(key)) return diskQuotaCache.get(key) ?? null;
  let text: string;
  try {
    text = readTail(file);
  } catch {
    return null; // do not cache transient read failures
  }
  const parsed = parseCodexQuotaInfo(text);
  if (diskQuotaCache.size >= DISK_QUOTA_CACHE_MAX) {
    const oldest = diskQuotaCache.keys().next().value;
    if (oldest !== undefined) diskQuotaCache.delete(oldest);
  }
  diskQuotaCache.set(key, parsed);
  return parsed;
}

export interface DiskCodexQuotaResult {
  quota: ParsedCodexQuota;
  mtimeMs: number;
}

const DATE_DIR_RE = /^\d{2,4}$/;

function sortDirEntriesNewestFirst(dirs: fs.Dirent[]): fs.Dirent[] {
  return dirs.sort((a, b) => {
    const aDate = DATE_DIR_RE.test(a.name);
    const bDate = DATE_DIR_RE.test(b.name);
    if (aDate !== bDate) return aDate ? -1 : 1;
    if (aDate && bDate) {
      const diff = Number(b.name) - Number(a.name);
      if (diff !== 0) return diff;
    }
    return b.name.localeCompare(a.name);
  });
}

// Lightweight scan of the most recent Codex rollout files on disk so Codex quota can be warmed/refreshed without waiting for a Stop hook.
// Prioritizes date-partitioned subdirectories (YYYY/MM/DD) newest-first, checks recent day buckets jointly by mtimeMs
// (so a resumed session in a prior day still wins), and continues scanning older days if recent rollouts have no live quota.
export function readLatestCodexQuotaFromDiskWithMeta(codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')): DiskCodexQuotaResult | null {
  try {
    const sessionsRoot = path.join(codexHome, 'sessions');
    if (!fs.existsSync(sessionsRoot)) return null;

    // Collect leaf directories containing rollouts in newest-date-first order (capped at 36 directories for safety).
    const leafDirs: string[] = [];
    const MAX_LEAF_DIRS = 36;
    const walkDirs = (dir: string, depth: number) => {
      if (depth > 4 || leafDirs.length >= MAX_LEAF_DIRS) return;
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      const hasRollout = entries.some(e => e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith('.jsonl'));
      if (hasRollout) leafDirs.push(dir);
      const subdirs = sortDirEntriesNewestFirst(entries.filter(e => e.isDirectory()));
      for (const d of subdirs) {
        if (leafDirs.length >= MAX_LEAF_DIRS) break;
        walkDirs(path.join(dir, d.name), depth + 1);
      }
    };
    walkDirs(sessionsRoot, 0);
    if (!leafDirs.length) return null;

    const collectFromDirs = (dirs: string[]) => {
      const out: { file: string; st: fs.Stats }[] = [];
      for (const dir of dirs) {
        let entries: fs.Dirent[];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
        for (const e of entries) {
          if (!e.isFile() || !e.name.startsWith('rollout-') || !e.name.endsWith('.jsonl')) continue;
          const full = path.join(dir, e.name);
          try {
            out.push({ file: full, st: fs.statSync(full) });
          } catch { /* vanished */ }
        }
      }
      out.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs);
      return out;
    };

    const now = Date.now();
    const MAX_FILES_CHECKED = 128;
    // Collect rollout files across all newest date-prioritized leaf directories and sort globally by mtimeMs.
    // Rank candidates by each rate_limits event's own timestamp (falling back to file mtimeMs) so an older rollout
    // whose mtime was touched by a non-token event (e.g. background cleanup) never shadows a genuinely newer quota.
    const candidates = collectFromDirs(leafDirs);
    let checked = 0;
    let best: DiskCodexQuotaResult | null = null;
    for (const c of candidates) {
      if (checked >= MAX_FILES_CHECKED) break;
      if (best && c.st.mtimeMs + 60_000 < best.mtimeMs) break;
      checked++;
      const parsed = readCodexQuotaInfoCached(c.file, c.st);
      if (parsed && parsed.windows.some(w => w.resetsAt > now)) {
        const effectiveTs = parsed.observedAt ?? c.st.mtimeMs;
        if (!best || effectiveTs > best.mtimeMs) {
          best = { quota: parsed, mtimeMs: effectiveTs };
        }
      }
    }
    return best;
  } catch { /* ignore */ }
  return null;
}

export function readLatestCodexQuotaFromDisk(codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')): ParsedCodexQuota | null {
  return readLatestCodexQuotaFromDiskWithMeta(codexHome)?.quota ?? null;
}

// Extracts live session context occupancy from Claude Code or Antigravity statusLine payloads.
export function parseStatusLineContext(agent: AgentKind, payload: Record<string, unknown> | null | undefined, now = Date.now()): SessionContext | null {
  if (!payload || typeof payload !== 'object') return null;
  const cw = payload.context_window as Record<string, unknown> | null | undefined;
  if (!cw || typeof cw !== 'object' || Array.isArray(cw)) return null;
  const modelRaw = payload.model;
  const model = typeof modelRaw === 'string'
    ? modelRaw
    : modelRaw && typeof modelRaw === 'object'
      ? (typeof (modelRaw as Record<string, unknown>).id === 'string'
        ? String((modelRaw as Record<string, unknown>).id)
        : typeof (modelRaw as Record<string, unknown>).display_name === 'string'
          ? String((modelRaw as Record<string, unknown>).display_name)
          : undefined)
      : undefined;
  const maxSize = isNum(cw.context_window_size) && cw.context_window_size > 0
    ? cw.context_window_size
    : inferContextWindowSize(model, agent);
  const cu = cw.current_usage && typeof cw.current_usage === 'object' ? (cw.current_usage as Record<string, unknown>) : null;
  const uncached = cu && isNum(cu.input_tokens) && cu.input_tokens >= 0 ? cu.input_tokens : 0;
  const cacheRead = cu && isNum(cu.cache_read_input_tokens) && cu.cache_read_input_tokens >= 0 ? cu.cache_read_input_tokens : 0;
  const cacheCreate = cu && isNum(cu.cache_creation_input_tokens) && cu.cache_creation_input_tokens >= 0 ? cu.cache_creation_input_tokens : 0;
  const cached = cacheRead + cacheCreate;
  let usedTokens = uncached + cached;
  let usedPercent: number | null = isNum(cw.used_percentage) ? pct(cw.used_percentage) : null;
  if (usedTokens === 0 && usedPercent !== null && maxSize > 0) {
    usedTokens = Math.round((usedPercent / 100) * maxSize);
  }
  if (usedPercent === null && usedTokens > 0 && maxSize > 0) {
    usedPercent = pct(Math.round((usedTokens / maxSize) * 1000) / 10);
  }
  if (usedPercent === null) return null;
  const totalIn = uncached + cached;
  const cacheHitRate = totalIn > 0 ? cacheRead / totalIn : null;
  return {
    contextWindowSize: maxSize,
    usedTokens,
    cachedTokens: cached,
    uncachedTokens: uncached || Math.max(0, usedTokens - cached),
    usedPercent,
    cacheHitRate,
    ...(model ? { model } : {}),
    updatedAt: now,
  };
}

const sameQuotaPayload = (a: QuotaInfo, b: QuotaWindow[], plan?: string, source?: QuotaInfo['source']) =>
  JSON.stringify(a.windows) === JSON.stringify(b) && (plan === undefined || a.plan === plan) && (source === undefined || a.source === source);

// Latest quota per agent kind, kept in memory and in a JSON file so it survives a restart.
export interface QuotaStore {
  all(): Partial<Record<AgentKind, QuotaInfo>>;
  // The new entry, or null (nothing changes) when the windows are the same as before or empty.
  set(agent: AgentKind, windows: QuotaWindow[], at?: number, meta?: { plan?: string; source?: QuotaInfo['source'] }): QuotaInfo | null;
  // Removes an entry (e.g. a deleted/disabled/re-targeted custom CLI bucket); returns true if one existed.
  delete(agent: AgentKind): boolean;
}

export function createQuotaStore(file: string): QuotaStore {
  let data: Partial<Record<AgentKind, QuotaInfo>> = {};
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [agent, q] of Object.entries(raw as Record<string, QuotaInfo>)) {
        const windows = Array.isArray(q?.windows)
          ? q.windows
            .filter(w => w && typeof w.label === 'string' && isNum(w.usedPercent) && isNum(w.resetsAt))
            .map(w => ({
              ...w,
              ...(w.windowMinutes === undefined && inferWindowMinutes(w.label) !== undefined
                ? { windowMinutes: inferWindowMinutes(w.label) }
                : {}),
            }))
          : [];
        if (windows.length && isNum(q.at)) {
          data[agent as AgentKind] = {
            windows,
            at: q.at,
            ...(typeof q.plan === 'string' && q.plan ? { plan: q.plan } : {}),
            ...(q.source ? { source: q.source } : {}),
          };
        }
      }
    }
  } catch { /* missing or corrupt: start empty */ }
  return {
    all: () => data,
    set(agent, windows, at = Date.now(), meta) {
      if (!windows.length) return null;
      const prev = data[agent];
      const nextPlan = meta?.plan ?? prev?.plan;
      const nextSource = meta?.source ?? prev?.source;
      if (prev && sameQuotaPayload(prev, windows, nextPlan, nextSource)) return null;
      const info: QuotaInfo = {
        windows,
        at,
        ...(nextPlan ? { plan: nextPlan } : {}),
        ...(nextSource ? { source: nextSource } : {}),
      };
      data = { ...data, [agent]: info };
      try {
        fs.writeFileSync(file, JSON.stringify(data));
      } catch (e) {
        console.warn('[quota.json]', (e as Error).message);
      }
      return info;
    },
    delete(agent) {
      if (!(agent in data)) return false;
      const next = { ...data };
      delete next[agent];
      data = next;
      try {
        fs.writeFileSync(file, JSON.stringify(data));
      } catch (e) {
        console.warn('[quota.json]', (e as Error).message);
      }
      return true;
    },
  };
}
