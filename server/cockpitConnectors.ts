import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type {
  CockpitCardInput,
  CockpitCardItem,
  CockpitCardMetric,
  CockpitCardSeverity,
  CockpitCardView,
  CockpitConnectorStatusView,
  CockpitTone,
  JarvisAlertCategory,
} from '../shared/protocol.ts';
import type { CockpitConnectorConfig } from './cockpitConfig.ts';
import { atomicWriteJsonFile, killProcessTree } from './cockpitLock.ts';

const MAX_CARDS_PER_CONNECTOR = 50;
const MAX_METRICS_PER_CARD = 6;
const MAX_ITEMS_PER_CARD = 20;
const MAX_STDERR_BYTES = 8 * 1024;
const CARD_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

interface CachedConnectorRecord {
  id: string;
  lastSuccessAt: number;
  ttlSec: number;
  cards: CockpitCardInput[];
}

interface ConnectorCacheDisk {
  version: 1;
  entries: Record<string, CachedConnectorRecord>;
}

interface ConnectorRuntimeState {
  status: 'idle' | 'running' | 'ok' | 'degraded';
  lastAttemptAt?: number;
  lastSuccessAt?: number;
  ttlSec?: number;
  errorCode?: string;
  errorMessage?: string;
  cards: CockpitCardInput[];
}

function asSeverity(v: unknown): CockpitCardSeverity {
  return v === 'ok' || v === 'warn' || v === 'urgent' ? v : 'info';
}

const VALID_JARVIS_CATEGORIES = new Set<JarvisAlertCategory>([
  'approval',
  'exception',
  'review_due',
  'experiment_ready',
  'backlink_anomaly',
  'site_probe',
  'creator_due',
  'radar',
]);

function asJarvisCategory(v: unknown): JarvisAlertCategory | undefined {
  return typeof v === 'string' && VALID_JARVIS_CATEGORIES.has(v as JarvisAlertCategory)
    ? (v as JarvisAlertCategory)
    : undefined;
}

function asPluginRoute(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const s = v.trim();
  if (!s || s.length > 160) return undefined;
  // Strictly allow hash or relative path routes (no protocol/scheme injection)
  if (!/^(?:#|\/)[A-Za-z0-9_./?=&%-]*$/.test(s)) return undefined;
  return s;
}

function asTone(v: unknown): CockpitTone {
  return v === 'ok' || v === 'warn' || v === 'danger' ? v : 'neutral';
}

function cut(s: unknown, maxLen: number): string {
  if (typeof s !== 'string') return '';
  return [...s.trim()].slice(0, maxLen).join('');
}

export function sanitizeCardInputList(rawCards: unknown): { cards: CockpitCardInput[]; truncated: boolean } {
  if (!Array.isArray(rawCards)) {
    throw new Error('cards 必须为数组');
  }
  const truncated = rawCards.length > MAX_CARDS_PER_CONNECTOR;
  const out: CockpitCardInput[] = [];
  const seen = new Set<string>();
  for (const item of rawCards.slice(0, MAX_CARDS_PER_CONNECTOR)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const o = item as Record<string, unknown>;
    const id = typeof o.id === 'string' ? o.id.trim() : '';
    const title = cut(o.title, 120);
    const summary = cut(o.summary, 600);
    if (!id || !CARD_ID_RE.test(id) || seen.has(id) || !title) continue;
    seen.add(id);

    const metrics: CockpitCardMetric[] = [];
    if (Array.isArray(o.metrics)) {
      for (const m of o.metrics.slice(0, MAX_METRICS_PER_CARD)) {
        if (!m || typeof m !== 'object' || Array.isArray(m)) continue;
        const mo = m as Record<string, unknown>;
        const label = cut(mo.label, 32);
        const value = cut(mo.value, 48);
        if (label && value) metrics.push({ label, value, tone: asTone(mo.tone) });
      }
    }

    const items: CockpitCardItem[] = [];
    if (Array.isArray(o.items)) {
      for (const it of o.items.slice(0, MAX_ITEMS_PER_CARD)) {
        if (!it || typeof it !== 'object' || Array.isArray(it)) continue;
        const io = it as Record<string, unknown>;
        const iTitle = cut(io.title, 120);
        if (!iTitle) continue;
        const subtitle = cut(io.subtitle, 200);
        const badge = cut(io.badge, 32);
        const dedupeKey = typeof io.dedupeKey === 'string' && CARD_ID_RE.test(io.dedupeKey.trim()) ? io.dedupeKey.trim() : undefined;
        const projectId = typeof io.projectId === 'string' && io.projectId.trim() ? io.projectId.trim().slice(0, 80) : undefined;
        const projectPath = typeof io.projectPath === 'string' && io.projectPath.trim() ? io.projectPath.trim().slice(0, 400) : undefined;
        const category = asJarvisCategory(io.category);
        const pluginId = typeof io.pluginId === 'string' && CARD_ID_RE.test(io.pluginId.trim()) ? io.pluginId.trim() : undefined;
        const pluginRoute = asPluginRoute(io.pluginRoute);
        const playbookId = typeof io.playbookId === 'string' && CARD_ID_RE.test(io.playbookId.trim()) ? io.playbookId.trim() : undefined;
        const playbookParams =
          io.playbookParams && typeof io.playbookParams === 'object' && !Array.isArray(io.playbookParams)
            ? (io.playbookParams as Record<string, unknown>)
            : undefined;
        const launchLabel = cut(io.launchLabel, 32) || undefined;
        const nonIdempotent = io.nonIdempotent === true ? true : undefined;
        items.push({
          title: iTitle,
          ...(subtitle ? { subtitle } : {}),
          ...(badge ? { badge } : {}),
          ...(dedupeKey ? { dedupeKey } : {}),
          ...(projectId ? { projectId } : {}),
          ...(projectPath ? { projectPath } : {}),
          ...(category ? { category } : {}),
          ...(pluginId ? { pluginId } : {}),
          ...(pluginRoute ? { pluginRoute } : {}),
          ...(playbookId ? { playbookId } : {}),
          ...(playbookParams ? { playbookParams } : {}),
          ...(launchLabel ? { launchLabel } : {}),
          ...(nonIdempotent ? { nonIdempotent } : {}),
          tone: asTone(io.tone),
        });
      }
    }

    let suggestedPlaybook: CockpitCardInput['suggestedPlaybook'];
    if (o.suggestedPlaybook && typeof o.suggestedPlaybook === 'object' && !Array.isArray(o.suggestedPlaybook)) {
      const sp = o.suggestedPlaybook as Record<string, unknown>;
      const playbookId = typeof sp.playbookId === 'string' ? sp.playbookId.trim() : '';
      const label = cut(sp.label, 48);
      if (playbookId && CARD_ID_RE.test(playbookId) && label) {
        const params =
          sp.params && typeof sp.params === 'object' && !Array.isArray(sp.params)
            ? (sp.params as Record<string, unknown>)
            : undefined;
        suggestedPlaybook = { playbookId, label, ...(params ? { params } : {}) };
      }
    }

    const rawDedupeKey = typeof o.dedupeKey === 'string' ? o.dedupeKey.trim().slice(0, 80) : '';
    out.push({
      id,
      ...(rawDedupeKey ? { dedupeKey: rawDedupeKey } : {}),
      title,
      summary,
      severity: asSeverity(o.severity),
      ...(typeof o.groupId === 'string' && CARD_ID_RE.test(o.groupId.trim()) ? { groupId: o.groupId.trim() } : {}),
      ...(typeof o.projectKey === 'string' && o.projectKey.trim() ? { projectKey: o.projectKey.trim().slice(0, 80) } : {}),
      ...(metrics.length ? { metrics } : {}),
      ...(items.length ? { items } : {}),
      ...(suggestedPlaybook ? { suggestedPlaybook } : {}),
      ...(typeof o.updatedAt === 'number' && Number.isFinite(o.updatedAt) ? { updatedAt: o.updatedAt } : {}),
    });
  }
  return { cards: out, truncated };
}

export function parseConnectorOutputV0(stdoutText: string, now: number): {
  generatedAt: number;
  ttlSec?: number;
  cards: CockpitCardInput[];
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdoutText);
  } catch (e) {
    throw Object.assign(new Error(`连接器输出不是合法 JSON：${(e as Error).message}`), { code: 'invalid-json' });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Object.assign(new Error('连接器输出根节点必须为对象'), { code: 'invalid-schema' });
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== 0) {
    throw Object.assign(new Error(`连接器协议版本不受支持：${String(obj.version)}（仅支持 version: 0）`), {
      code: 'unsupported-version',
    });
  }
  const { cards } = sanitizeCardInputList(obj.cards);
  const generatedAt =
    typeof obj.generatedAt === 'number' && Number.isFinite(obj.generatedAt) ? obj.generatedAt : now;
  const ttlSec =
    typeof obj.ttlSec === 'number' && Number.isFinite(obj.ttlSec)
      ? Math.max(30, Math.min(3600, Math.round(obj.ttlSec)))
      : undefined;
  return { generatedAt, ...(ttlSec !== undefined ? { ttlSec } : {}), cards };
}

export class CockpitConnectorManager {
  private readonly cacheFile: string;
  private configs = new Map<string, CockpitConnectorConfig>();
  private readonly states = new Map<string, ConnectorRuntimeState>();
  private readonly inflight = new Map<string, Promise<void>>();
  private readonly onChange: () => void;
  private readonly now: () => number;

  constructor(opts: {
    stateDir: string;
    configs: readonly CockpitConnectorConfig[];
    onChange?: () => void;
    now?: () => number;
  }) {
    this.cacheFile = path.join(opts.stateDir, 'cockpit', 'connector-cache.json');
    this.onChange = opts.onChange ?? (() => {});
    this.now = opts.now ?? (() => Date.now());
    this.loadCacheFromDisk();
    this.setConfigs(opts.configs);
  }

  private loadCacheFromDisk(): void {
    try {
      const raw = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8')) as ConnectorCacheDisk;
      if (raw && raw.version === 1 && raw.entries && typeof raw.entries === 'object') {
        for (const [id, rec] of Object.entries(raw.entries)) {
          if (!rec || !Array.isArray(rec.cards) || typeof rec.lastSuccessAt !== 'number') continue;
          this.states.set(id, {
            status: 'ok',
            lastSuccessAt: rec.lastSuccessAt,
            ttlSec: rec.ttlSec,
            cards: rec.cards,
          });
        }
      }
    } catch { /* missing or corrupt cache: start empty */ }
  }

  private persistCache(): void {
    const entries: Record<string, CachedConnectorRecord> = {};
    for (const [id, st] of this.states) {
      if (st.lastSuccessAt && st.cards.length > 0) {
        entries[id] = {
          id,
          lastSuccessAt: st.lastSuccessAt,
          ttlSec: st.ttlSec ?? 300,
          cards: st.cards,
        };
      }
    }
    try {
      atomicWriteJsonFile(this.cacheFile, { version: 1, entries } satisfies ConnectorCacheDisk);
    } catch (e) {
      console.warn('[cockpit-connectors] 缓存写入失败：', (e as Error).message);
    }
  }

  setConfigs(configs: readonly CockpitConnectorConfig[]): void {
    const next = new Map<string, CockpitConnectorConfig>();
    for (const c of configs) {
      next.set(c.id, c);
      if (!this.states.has(c.id)) {
        this.states.set(c.id, { status: 'idle', cards: [] });
      }
    }
    this.configs = next;
  }

  getStatuses(): CockpitConnectorStatusView[] {
    const curNow = this.now();
    const out: CockpitConnectorStatusView[] = [];
    for (const cfg of this.configs.values()) {
      const st = this.states.get(cfg.id) ?? { status: 'idle' as const, cards: [] };
      const ttlMs = (st.ttlSec ?? cfg.cacheTtlSec) * 1000;
      const stale = Boolean(st.lastSuccessAt && curNow - st.lastSuccessAt > ttlMs);
      out.push({
        id: cfg.id,
        name: cfg.name,
        groupId: cfg.groupId,
        enabled: cfg.enabled,
        status: st.status,
        ...(st.lastSuccessAt !== undefined ? { lastSuccessAt: st.lastSuccessAt } : {}),
        ...(st.lastAttemptAt !== undefined ? { lastAttemptAt: st.lastAttemptAt } : {}),
        stale: st.status === 'degraded' || stale,
        ...(st.lastSuccessAt !== undefined ? { staleAt: st.lastSuccessAt + ttlMs } : {}),
        ...(st.errorCode ? { errorCode: st.errorCode } : {}),
        ...(st.errorMessage ? { errorMessage: st.errorMessage } : {}),
        cardCount: st.cards.length,
      });
    }
    return out;
  }

  getCards(): CockpitCardView[] {
    const curNow = this.now();
    const out: CockpitCardView[] = [];
    for (const cfg of this.configs.values()) {
      if (!cfg.enabled) continue;
      const st = this.states.get(cfg.id);
      if (!st) continue;
      const ttlMs = (st.ttlSec ?? cfg.cacheTtlSec) * 1000;
      const isStale = st.status === 'degraded' || Boolean(st.lastSuccessAt && curNow - st.lastSuccessAt > ttlMs);
      for (const c of st.cards) {
        out.push({
          ...c,
          sourceKind: 'connector',
          sourceId: cfg.id,
          sourceName: cfg.name,
          groupId: c.groupId ?? cfg.groupId,
          ...(isStale ? { stale: true } : {}),
          updatedAt: c.updatedAt ?? st.lastSuccessAt,
        });
      }
      if (st.status === 'degraded') {
        out.push({
          id: `__degraded__${cfg.id}`,
          title: `${cfg.name} · 连接器异常降级`,
          summary: st.errorMessage || '连接器执行失败，已隔离降级，不影响 Shoal 主进程。',
          severity: 'warn',
          sourceKind: 'connector',
          sourceId: cfg.id,
          sourceName: cfg.name,
          groupId: cfg.groupId,
          degraded: true,
          stale: true,
          updatedAt: st.lastAttemptAt ?? curNow,
        });
      }
    }
    return out;
  }

  async refreshOne(id: string, opts?: { force?: boolean }): Promise<CockpitConnectorStatusView | null> {
    const cfg = this.configs.get(id);
    if (!cfg || !cfg.enabled) return null;
    const existing = this.inflight.get(id);
    if (existing) {
      await existing;
      return this.getStatuses().find(s => s.id === id) ?? null;
    }
    const st = this.states.get(id) ?? { status: 'idle' as const, cards: [] };
    const curNow = this.now();
    const ttlMs = (st.ttlSec ?? cfg.cacheTtlSec) * 1000;
    if (!opts?.force && st.status === 'ok' && st.lastSuccessAt && curNow - st.lastSuccessAt < ttlMs) {
      return this.getStatuses().find(s => s.id === id) ?? null;
    }

    const run = this.executeConnector(cfg).finally(() => {
      if (this.inflight.get(id) === run) this.inflight.delete(id);
    });
    this.inflight.set(id, run);
    await run;
    return this.getStatuses().find(s => s.id === id) ?? null;
  }

  async refreshAll(opts?: { force?: boolean }): Promise<CockpitConnectorStatusView[]> {
    const ids = [...this.configs.values()].filter(c => c.enabled).map(c => c.id);
    // Run connectors sequentially with isolation so one slow/failing script never spikes CPU or blocks others
    for (const id of ids) {
      await this.refreshOne(id, opts);
    }
    return this.getStatuses();
  }

  private async executeConnector(cfg: CockpitConnectorConfig): Promise<void> {
    const prev = this.states.get(cfg.id) ?? { status: 'idle' as const, cards: [] };
    const attemptAt = this.now();
    this.states.set(cfg.id, { ...prev, status: 'running', lastAttemptAt: attemptAt });
    this.onChange();

    const fail = (errorCode: string, errorMessage: string) => {
      // Preserve last successful cards as stale cache while emitting an isolated degraded status
      this.states.set(cfg.id, {
        ...prev,
        status: 'degraded',
        lastAttemptAt: attemptAt,
        errorCode,
        errorMessage: errorMessage.slice(0, 400),
      });
      this.onChange();
    };

    try {
      const result = await this.spawnConnectorProcess(cfg);
      const parsed = parseConnectorOutputV0(result.stdout, this.now());
      this.states.set(cfg.id, {
        status: 'ok',
        lastAttemptAt: attemptAt,
        lastSuccessAt: parsed.generatedAt,
        ttlSec: parsed.ttlSec ?? cfg.cacheTtlSec,
        cards: parsed.cards,
      });
      this.persistCache();
      this.onChange();
    } catch (e) {
      const err = e as Error & { code?: string };
      fail(err.code || 'connector-error', err.message || '连接器执行失败');
    }
  }

  private spawnConnectorProcess(cfg: CockpitConnectorConfig): Promise<{ stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const [file, ...args] = cfg.command;
      const detachedPosix = process.platform !== 'win32';
      let settled = false;
      let stdoutBytes = 0;
      const stdoutChunks: Buffer[] = [];
      let stderrBuf = '';
      let timer: ReturnType<typeof setTimeout> | undefined;

      const finishErr = (code: string, message: string) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        reject(Object.assign(new Error(message), { code }));
      };

      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(file, args, {
          cwd: cfg.cwd,
          shell: false,
          windowsHide: true,
          detached: detachedPosix,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            ...process.env,
            SHOAL_CONNECTOR_PROTOCOL: '0',
            SHOAL_CONNECTOR_ID: cfg.id,
          },
        });
      } catch (e) {
        return finishErr('spawn-failed', `无法启动连接器进程：${(e as Error).message}`);
      }

      timer = setTimeout(() => {
        if (child.pid) void killProcessTree(child.pid, detachedPosix, true);
        finishErr('timeout', `连接器执行超过 ${Math.round(cfg.timeoutMs / 1000)}s 已中止`);
      }, cfg.timeoutMs);
      timer.unref?.();

      child.stdout?.on('data', (chunk: Buffer) => {
        if (settled) return;
        stdoutBytes += chunk.length;
        if (stdoutBytes > cfg.maxOutputBytes) {
          if (child.pid) void killProcessTree(child.pid, detachedPosix, true);
          finishErr('output-too-large', `连接器输出超过上限 ${Math.round(cfg.maxOutputBytes / 1024)} KB 已中止`);
          return;
        }
        stdoutChunks.push(chunk);
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderrBuf.length < MAX_STDERR_BYTES) {
          stderrBuf += chunk.toString('utf8');
          if (stderrBuf.length > MAX_STDERR_BYTES) stderrBuf = stderrBuf.slice(-MAX_STDERR_BYTES);
        }
      });

      child.on('error', e => {
        finishErr('spawn-error', `连接器进程启动失败：${e.message}`);
      });

      child.on('close', (code, signal) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (code !== 0) {
          const tail = stderrBuf.trim().split(/\r?\n/).slice(-2).join(' | ');
          reject(
            Object.assign(
              new Error(`连接器异常退出（code=${code ?? 'null'}${signal ? `, signal=${signal}` : ''}）${tail ? `：${tail}` : ''}`),
              { code: 'nonzero-exit' },
            ),
          );
          return;
        }
        resolve({ stdout: Buffer.concat(stdoutChunks).toString('utf8'), stderr: stderrBuf });
      });
    });
  }
}
