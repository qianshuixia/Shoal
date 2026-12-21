import { Worker } from 'node:worker_threads';
import type {
  Settings,
  UsageDayResponse,
  UsageHeatmapResponse,
  UsageIndexingStatus,
  UsageReport,
} from '../shared/protocol.ts';
import type { Usage } from './usage.ts';
import type {
  DayQueryParams,
  HeatmapQueryParams,
  UsageQueryParams,
} from './machineUsageEngine.ts';
import type { WorkerRpcRequest, WorkerRpcResponse } from './machineUsageWorker.ts';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type WorkerRpcPayload = DistributiveOmit<WorkerRpcRequest, 'id'>;

export interface MachineUsageOptions {
  stateDir: string;
  usage: Usage;
  getSettings: () => Settings | null;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  bootDelayMs?: number;
  fastScanIntervalMs?: number;
  fullReconcileIntervalMs?: number;
}

const DEFAULT_BOOT_DELAY_MS = 2_000;
const DEFAULT_FAST_SCAN_MS = 60_000;
const DEFAULT_FULL_RECONCILE_MS = 30 * 60_000;
const RPC_TIMEOUT_MS = 30_000;
const SCAN_RPC_TIMEOUT_MS = 600_000; // cold full scan of thousands of files + large .zst archives
const CLOSE_TIMEOUT_MS = 4_000;

export function createMachineUsage(opts: MachineUsageOptions) {
  let worker: Worker | null = null;
  let nextId = 1;
  let closing = false;
  let restartCount = 0;
  let scanInFlight: Promise<UsageIndexingStatus> | null = null;
  let scanInFlightMode: 'incremental' | 'full' | null = null;
  let pendingFullScan = false;
  let rescanInFlight: Promise<UsageIndexingStatus> | null = null;
  let bootTimer: NodeJS.Timeout | null = null;
  let fastTimer: NodeJS.Timeout | null = null;
  let fullTimer: NodeJS.Timeout | null = null;
  let shoalSyncTimer: NodeJS.Timeout | null = null;

  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();

  function rejectAllPending(reason: string): void {
    for (const [id, p] of pending) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
      pending.delete(id);
    }
  }

  function ensureWorker(): Worker {
    if (closing) throw new Error('MachineUsage is closing');
    if (worker) return worker;

    const workerUrl = new URL('./machineUsageWorker.ts', import.meta.url);
    const w = new Worker(workerUrl, {
      workerData: {
        stateDir: opts.stateDir,
        ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
        ...(opts.env ? { env: opts.env } : {}),
        ...(opts.platform ? { platform: opts.platform } : {}),
        settings: opts.getSettings(),
      },
    });

    w.on('message', (msg: WorkerRpcResponse) => {
      const p = pending.get(msg.id);
      if (!p) return;
      clearTimeout(p.timer);
      pending.delete(msg.id);
      if (msg.ok) p.resolve(msg.result);
      else p.reject(new Error(msg.error));
    });

    w.on('error', (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[machineUsage] worker 错误：', msg);
      if (worker === w) worker = null;
      rejectAllPending(`worker error: ${msg}`);
    });

    w.on('exit', (code) => {
      if (worker === w) worker = null;
      if (!closing && code !== 0) {
        console.warn(`[machineUsage] worker 异常退出（code=${code}）`);
        rejectAllPending(`worker exited with code ${code}`);
        if (restartCount < 3) {
          restartCount++;
        }
      }
    });

    worker = w;
    return w;
  }

  function rpc<T>(req: WorkerRpcPayload, timeoutMs = RPC_TIMEOUT_MS): Promise<T> {
    const w = ensureWorker();
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`machineUsage RPC timeout (${req.op})`));
      }, timeoutMs);
      timer.unref?.();
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      w.postMessage({ ...req, id });
    });
  }

  // Subscribe to usage.ts generation bumps so Worker retracts late-claimed Shoal files promptly
  const unsubUsage = opts.usage.onScanChanged(() => {
    if (closing || !worker) return;
    if (shoalSyncTimer) return;
    shoalSyncTimer = setTimeout(() => {
      shoalSyncTimer = null;
      if (closing || !worker) return;
      const snap = opts.usage.ownershipSnapshot(false);
      void rpc({ op: 'syncShoal', snapshot: snap }).catch(() => { /* retry on next query */ });
    }, 800);
    shoalSyncTimer.unref?.();
  });

  function triggerScan(mode: 'incremental' | 'full' = 'incremental'): Promise<UsageIndexingStatus> {
    if (rescanInFlight) return rescanInFlight;
    if (scanInFlight) {
      // Never swallow a requested 'full' reconcile behind an in-flight 'incremental' fast scan!
      if (mode === 'full' && scanInFlightMode !== 'full') pendingFullScan = true;
      return scanInFlight;
    }
    const snap = opts.usage.ownershipSnapshot(false);
    scanInFlightMode = mode;
    const p = rpc<UsageIndexingStatus>({
      op: 'scan',
      mode,
      snapshot: snap,
      settings: opts.getSettings(),
    }, SCAN_RPC_TIMEOUT_MS).finally(() => {
      if (scanInFlight === p) {
        scanInFlight = null;
        scanInFlightMode = null;
        if (pendingFullScan && !closing) {
          pendingFullScan = false;
          void triggerScan('full').catch(() => { /* non-fatal */ });
        }
      }
    });
    scanInFlight = p;
    return p;
  }

  function startBackgroundIndexing(): void {
    if (closing) return;
    const bootDelay = opts.bootDelayMs ?? DEFAULT_BOOT_DELAY_MS;
    const fastInterval = opts.fastScanIntervalMs ?? DEFAULT_FAST_SCAN_MS;
    const fullInterval = opts.fullReconcileIntervalMs ?? DEFAULT_FULL_RECONCILE_MS;

    if (!bootTimer) {
      bootTimer = setTimeout(() => {
        bootTimer = null;
        if (!closing) void triggerScan('full').catch((e) => console.warn('[machineUsage] 首次全量索引失败：', (e as Error).message));
      }, bootDelay);
      bootTimer.unref?.();
    }
    if (!fastTimer) {
      fastTimer = setInterval(() => {
        if (!closing) void triggerScan('incremental').catch(() => { /* non-fatal */ });
      }, fastInterval);
      fastTimer.unref?.();
    }
    if (!fullTimer) {
      fullTimer = setInterval(() => {
        if (!closing) void triggerScan('full').catch(() => { /* non-fatal */ });
      }, fullInterval);
      fullTimer.unref?.();
    }
  }

  async function report(params: UsageQueryParams): Promise<UsageReport> {
    const snap = opts.usage.ownershipSnapshot(false);
    return rpc<UsageReport>({ op: 'report', params, snapshot: snap });
  }

  async function heatmap(params: HeatmapQueryParams): Promise<UsageHeatmapResponse> {
    const snap = opts.usage.ownershipSnapshot(false);
    return rpc<UsageHeatmapResponse>({ op: 'heatmap', params, snapshot: snap });
  }

  async function day(params: DayQueryParams): Promise<UsageDayResponse> {
    const snap = opts.usage.ownershipSnapshot(false);
    return rpc<UsageDayResponse>({ op: 'day', params, snapshot: snap });
  }

  async function rescan(mode: 'verify' | 'rebuild_from_disk' = 'verify'): Promise<UsageIndexingStatus> {
    if (rescanInFlight) return rescanInFlight;
    const snap = opts.usage.ownershipSnapshot(true);
    const p = rpc<UsageIndexingStatus>({
      op: 'rescan',
      mode,
      snapshot: snap,
      settings: opts.getSettings(),
    }, SCAN_RPC_TIMEOUT_MS).finally(() => {
      if (rescanInFlight === p) rescanInFlight = null;
    });
    rescanInFlight = p;
    return p;
  }

  async function status(includeForkDetails = false): Promise<UsageIndexingStatus> {
    return rpc<UsageIndexingStatus>({ op: 'status', includeForkDetails });
  }

  async function close(): Promise<void> {
    if (closing) return;
    closing = true;
    unsubUsage();
    if (bootTimer) { clearTimeout(bootTimer); bootTimer = null; }
    if (fastTimer) { clearInterval(fastTimer); fastTimer = null; }
    if (fullTimer) { clearInterval(fullTimer); fullTimer = null; }
    if (shoalSyncTimer) { clearTimeout(shoalSyncTimer); shoalSyncTimer = null; }

    const w = worker;
    if (!w) return;
    try {
      await new Promise<void>((resolve) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          resolve();
        }, CLOSE_TIMEOUT_MS);
        timer.unref?.();
        pending.set(id, {
          resolve: () => resolve(),
          reject: () => resolve(),
          timer,
        });
        w.postMessage({ id, op: 'close' } satisfies WorkerRpcRequest);
      });
    } catch {
      // fall through to terminate
    }
    try {
      await w.terminate();
    } catch {
      // ignore
    }
    worker = null;
    rejectAllPending('machineUsage closed');
  }

  return {
    startBackgroundIndexing,
    scan: triggerScan,
    rescan,
    report,
    heatmap,
    day,
    status,
    close,
  };
}

export type MachineUsage = ReturnType<typeof createMachineUsage>;
