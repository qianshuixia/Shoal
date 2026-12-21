import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { CockpitServiceConfig } from './cockpitConfig.ts';
import { killProcessTree } from './cockpitLock.ts';

export type CockpitServiceRuntimeState = 'stopped' | 'starting' | 'running' | 'external' | 'crashed';

export interface CockpitServiceStatus {
  id: string;
  name: string;
  enabled: boolean;
  state: CockpitServiceRuntimeState;
  managed: boolean;
  pid?: number;
  healthUrl?: string;
  restarts: number;
  startedAt?: number;
  lastExitCode?: number | null;
  lastError?: string;
}

interface ManagedServiceEntry {
  config: CockpitServiceConfig;
  state: CockpitServiceRuntimeState;
  managed: boolean;
  child: ChildProcess | null;
  pid?: number;
  startedAt?: number;
  lastExitCode?: number | null;
  lastError?: string;
  restarts: number;
  recentCrashTimes: number[];
  restartTimer: ReturnType<typeof setTimeout> | null;
  generation: number;
}

const MAX_LOG_BYTES = 2 * 1024 * 1024;
const CRASH_WINDOW_MS = 5 * 60_000;
const MAX_CRASHES_IN_WINDOW = 5;
const HEALTH_PROBE_TIMEOUT_MS = 1500;
const HEALTH_POLL_INTERVAL_MS = 400;

async function probeLoopbackHealth(healthUrl: string, timeoutMs = HEALTH_PROBE_TIMEOUT_MS): Promise<boolean> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(healthUrl, { signal: ctrl.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function openRotatedLogFd(stateDir: string, serviceId: string): number | null {
  try {
    const logsDir = path.join(stateDir, 'cockpit', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const logPath = path.join(logsDir, `service-${serviceId}.log`);
    try {
      const st = fs.statSync(logPath);
      if (st.size >= MAX_LOG_BYTES) {
        const prevPath = path.join(logsDir, `service-${serviceId}.prev.log`);
        try { fs.unlinkSync(prevPath); } catch { /* ignore */ }
        fs.renameSync(logPath, prevPath);
      }
    } catch { /* file does not exist yet */ }
    return fs.openSync(logPath, 'a');
  } catch {
    return null;
  }
}

function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise(resolve => {
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('close', onEnd);
      child.off('exit', onEnd);
      resolve(ok);
    };
    const onEnd = () => done(true);
    const timer = setTimeout(() => done(false), timeoutMs);
    timer.unref?.();
    child.once('close', onEnd);
    child.once('exit', onEnd);
  });
}

export interface CockpitServiceManagerOptions {
  stateDir: string;
  onChange?: () => void;
  log?: (msg: string) => void;
  now?: () => number;
  probeHealth?: (url: string) => Promise<boolean>;
}

/**
 * Declarative companion service supervisor for Shoal Cockpit.
 *
 * - Probes loopback `healthUrl` before spawning: if already up externally, tracks as `external`
 *   and never double-spawns or kills the external process on shutdown.
 * - Spawns missing services silently (`windowsHide: true`, zero shell interpolation) with rotated logs.
 * - Supports live reload (`syncConfigs`), bounded exponential-backoff restarts, and clean full-tree
 *   termination (`shutdown`) when Shoal exits.
 */
export class CockpitServiceManager {
  private readonly stateDir: string;
  private readonly onChange?: () => void;
  private readonly log: (msg: string) => void;
  private readonly now: () => number;
  private readonly probe: (url: string) => Promise<boolean>;
  private readonly entries = new Map<string, ManagedServiceEntry>();
  private shuttingDown = false;

  constructor(opts: CockpitServiceManagerOptions) {
    this.stateDir = opts.stateDir;
    this.onChange = opts.onChange;
    this.log = opts.log ?? (msg => console.log(`[cockpit-service] ${msg}`));
    this.now = opts.now ?? (() => Date.now());
    this.probe = opts.probeHealth ?? (url => probeLoopbackHealth(url));
  }

  listStatuses(): CockpitServiceStatus[] {
    return [...this.entries.values()].map(e => ({
      id: e.config.id,
      name: e.config.name,
      enabled: e.config.enabled,
      state: e.state,
      managed: e.managed,
      ...(e.pid !== undefined ? { pid: e.pid } : {}),
      ...(e.config.healthUrl ? { healthUrl: e.config.healthUrl } : {}),
      restarts: e.restarts,
      ...(e.startedAt !== undefined ? { startedAt: e.startedAt } : {}),
      ...(e.lastExitCode !== undefined ? { lastExitCode: e.lastExitCode } : {}),
      ...(e.lastError ? { lastError: e.lastError } : {}),
    }));
  }

  syncConfigs(configs: CockpitServiceConfig[]): void {
    if (this.shuttingDown) return;
    const nextById = new Map(configs.map(c => [c.id, c]));

    // 1) Stop removed or disabled services
    for (const [id, entry] of [...this.entries.entries()]) {
      const next = nextById.get(id);
      if (!next) {
        void this.stopEntry(entry).then(() => {
          if (this.entries.get(id) === entry) this.entries.delete(id);
          this.onChange?.();
        });
        continue;
      }
      if (!next.enabled) {
        entry.config = next;
        void this.stopEntry(entry).then(() => {
          this.onChange?.();
        });
        continue;
      }
      if (entry.config.configHash !== next.configHash) {
        entry.config = next;
        entry.restarts = 0;
        entry.recentCrashTimes = [];
        void this.stopEntry(entry).then(() => {
          if (!this.shuttingDown && this.entries.get(id) === entry && entry.config.enabled && entry.config.startMode === 'eager') {
            void this.ensureStarted(entry);
          }
        });
        continue;
      }
      // Unchanged enabled service: ensure running if eager & previously stopped
      entry.config = next;
      if (entry.state === 'stopped' && next.startMode === 'eager') {
        void this.ensureStarted(entry);
      }
    }

    // 2) Register & start newly added eager services
    for (const cfg of configs) {
      if (this.entries.has(cfg.id)) continue;
      const entry: ManagedServiceEntry = {
        config: cfg,
        state: 'stopped',
        managed: false,
        child: null,
        restarts: 0,
        recentCrashTimes: [],
        restartTimer: null,
        generation: 0,
      };
      this.entries.set(cfg.id, entry);
      if (cfg.enabled && cfg.startMode === 'eager') {
        void this.ensureStarted(entry);
      }
    }
    this.onChange?.();
  }

  async startService(id: string): Promise<boolean> {
    if (this.shuttingDown) return false;
    const entry = this.entries.get(id);
    if (!entry || !entry.config.enabled) return false;
    entry.recentCrashTimes = [];
    if (entry.state === 'crashed' || entry.state === 'stopped') {
      entry.restarts = 0;
      await this.ensureStarted(entry);
      return true;
    }
    if (entry.state === 'external' && entry.config.healthUrl) {
      const ok = await this.probe(entry.config.healthUrl);
      if (!ok) {
        entry.state = 'stopped';
        await this.ensureStarted(entry);
      }
      return true;
    }
    return true;
  }

  async restartService(id: string): Promise<boolean> {
    if (this.shuttingDown) return false;
    const entry = this.entries.get(id);
    if (!entry || !entry.config.enabled) return false;
    entry.restarts = 0;
    entry.recentCrashTimes = [];
    await this.stopEntry(entry);
    if (!this.shuttingDown && this.entries.get(id) === entry && entry.config.enabled) {
      await this.ensureStarted(entry);
    }
    return true;
  }

  async waitUntilReady(id: string, timeoutMs = 15_000): Promise<CockpitServiceStatus | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const entry = this.entries.get(id);
      if (!entry) return null;
      if (entry.state === 'running' || entry.state === 'external' || entry.state === 'crashed') {
        return this.listStatuses().find(s => s.id === id) ?? null;
      }
      await new Promise(r => setTimeout(r, 100));
    }
    return this.listStatuses().find(s => s.id === id) ?? null;
  }

  private async ensureStarted(entry: ManagedServiceEntry): Promise<void> {
    if (this.shuttingDown || !entry.config.enabled) return;
    if (entry.restartTimer) {
      clearTimeout(entry.restartTimer);
      entry.restartTimer = null;
    }
    if (entry.child && entry.child.exitCode === null && entry.child.signalCode === null) return;

    const gen = ++entry.generation;
    entry.state = 'starting';
    entry.lastError = undefined;
    this.onChange?.();

    const { config } = entry;
    if (config.healthUrl) {
      const alreadyUp = await this.probe(config.healthUrl);
      if (this.shuttingDown || entry.generation !== gen) return;
      if (alreadyUp) {
        entry.state = 'external';
        entry.managed = false;
        entry.pid = undefined;
        entry.startedAt = this.now();
        this.log(`${config.id} already healthy at ${config.healthUrl}; reusing external instance`);
        this.onChange?.();
        return;
      }
    }

    if (config.cwd) {
      try {
        if (!fs.statSync(config.cwd).isDirectory()) {
          entry.state = 'crashed';
          entry.lastError = `工作目录不是文件夹：${config.cwd}`;
          this.log(`${config.id} failed to start: ${entry.lastError}`);
          this.onChange?.();
          return;
        }
      } catch {
        entry.state = 'crashed';
        entry.lastError = `工作目录不存在：${config.cwd}`;
        this.log(`${config.id} failed to start: ${entry.lastError}`);
        this.onChange?.();
        return;
      }
    }

    const logFd = openRotatedLogFd(this.stateDir, config.id);
    const detachedPosix = process.platform !== 'win32';
    let child: ChildProcess;
    try {
      const [bin, ...args] = config.command;
      child = spawn(bin, args, {
        cwd: config.cwd,
        env: config.env ? { ...process.env, ...config.env } : process.env,
        stdio: logFd !== null ? ['ignore', logFd, logFd] : 'ignore',
        windowsHide: true,
        detached: detachedPosix,
      });
    } catch (e) {
      if (logFd !== null) {
        try { fs.closeSync(logFd); } catch { /* ignore */ }
      }
      entry.state = 'crashed';
      entry.lastError = (e as Error).message;
      this.log(`${config.id} spawn error: ${entry.lastError}`);
      this.onChange?.();
      return;
    }

    // Parent no longer needs the fd once inherited by child
    if (logFd !== null) {
      try { fs.closeSync(logFd); } catch { /* ignore */ }
    }

    entry.child = child;
    entry.managed = true;
    entry.pid = child.pid;
    entry.startedAt = this.now();
    this.log(`started ${config.id} (pid=${child.pid ?? '?'})`);

    child.once('error', err => {
      if (entry.generation !== gen) return;
      entry.lastError = err.message;
      this.log(`${config.id} process error: ${err.message}`);
    });

    child.once('exit', (code, signal) => {
      if (entry.child === child) {
        entry.child = null;
        entry.pid = undefined;
      }
      if (entry.generation !== gen || this.shuttingDown) {
        if (!this.shuttingDown && entry.state !== 'stopped') {
          entry.state = 'stopped';
        }
        return;
      }
      entry.lastExitCode = code;
      const reason = signal ? `signal ${signal}` : `exit ${code ?? 'unknown'}`;
      this.log(`${config.id} exited unexpectedly (${reason})`);

      if (!entry.config.restartOnExit || !entry.config.enabled) {
        entry.state = 'stopped';
        entry.lastError = reason;
        this.onChange?.();
        return;
      }

      const nowMs = this.now();
      entry.recentCrashTimes = entry.recentCrashTimes.filter(t => nowMs - t < CRASH_WINDOW_MS);
      entry.recentCrashTimes.push(nowMs);
      if (entry.recentCrashTimes.length >= MAX_CRASHES_IN_WINDOW) {
        entry.state = 'crashed';
        entry.lastError = `5 分钟内连续异常退出 ${entry.recentCrashTimes.length} 次（末次 ${reason}），已停止自动重启`;
        this.log(`${config.id} circuit breaker tripped: ${entry.lastError}`);
        this.onChange?.();
        return;
      }

      entry.restarts += 1;
      const backoffMs = Math.min(30_000, 2000 * Math.pow(2, Math.min(entry.restarts - 1, 4)));
      entry.state = 'starting';
      entry.lastError = `异常退出（${reason}），${Math.round(backoffMs / 1000)}s 后第 ${entry.restarts} 次重试`;
      this.onChange?.();
      entry.restartTimer = setTimeout(() => {
        entry.restartTimer = null;
        if (!this.shuttingDown && entry.generation === gen && entry.config.enabled) {
          void this.ensureStarted(entry);
        }
      }, backoffMs);
      entry.restartTimer.unref?.();
    });

    // Wait for readiness probe (or brief stability window if no healthUrl)
    if (config.healthUrl) {
      const deadline = Date.now() + config.startupTimeoutMs;
      while (Date.now() < deadline) {
        if (this.shuttingDown || entry.generation !== gen || entry.child !== child) return;
        const ok = await this.probe(config.healthUrl);
        if (this.shuttingDown || entry.generation !== gen || entry.child !== child) return;
        if (ok) {
          entry.state = 'running';
          this.log(`${config.id} healthy at ${config.healthUrl} (pid=${child.pid ?? '?'})`);
          this.onChange?.();
          return;
        }
        await new Promise(r => setTimeout(r, HEALTH_POLL_INTERVAL_MS));
      }
      if (this.shuttingDown || entry.generation !== gen || entry.child !== child) return;
      // Still alive after startupTimeoutMs — mark running with warning rather than killing slow booters
      entry.state = 'running';
      entry.lastError = `启动超过 ${Math.round(config.startupTimeoutMs / 1000)}s 仍未响应健康检查，进程仍在运行`;
      this.onChange?.();
    } else {
      await new Promise(r => setTimeout(r, 300));
      if (this.shuttingDown || entry.generation !== gen || entry.child !== child) return;
      entry.state = 'running';
      this.onChange?.();
    }
  }

  private async stopEntry(entry: ManagedServiceEntry): Promise<void> {
    entry.generation += 1;
    if (entry.restartTimer) {
      clearTimeout(entry.restartTimer);
      entry.restartTimer = null;
    }
    const child = entry.child;
    const pid = child?.pid ?? entry.pid;
    entry.child = null;
    entry.pid = undefined;
    const wasManaged = entry.managed;
    entry.managed = false;
    entry.state = 'stopped';

    if (!wasManaged || !child || !pid) return;
    if (child.exitCode !== null || child.signalCode !== null) return;

    const detachedPosix = process.platform !== 'win32';
    this.log(`stopping ${entry.config.id} (pid=${pid})`);
    if (process.platform === 'win32') {
      await killProcessTree(pid, false, true);
      await waitForChildExit(child, 3500);
    } else {
      await killProcessTree(pid, detachedPosix, false);
      const exited = await waitForChildExit(child, 2500);
      if (!exited) {
        await killProcessTree(pid, detachedPosix, true);
        await waitForChildExit(child, 1500);
      }
    }
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    const entries = [...this.entries.values()];
    await Promise.allSettled(entries.map(e => this.stopEntry(e)));
  }
}
