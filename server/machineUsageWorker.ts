import { parentPort, workerData } from 'node:worker_threads';
import type { Settings } from '../shared/protocol.ts';
import type { ShoalOwnershipSnapshot } from './usage.ts';
import {
  type DayQueryParams,
  type HeatmapQueryParams,
  MachineUsageEngine,
  type MachineUsageEngineOptions,
  type UsageQueryParams,
} from './machineUsageEngine.ts';

export type WorkerRpcRequest =
  | { id: number; op: 'scan'; mode?: 'incremental' | 'full'; snapshot?: ShoalOwnershipSnapshot | null; settings?: Settings | null }
  | { id: number; op: 'rescan'; mode?: 'verify' | 'rebuild_from_disk'; snapshot?: ShoalOwnershipSnapshot | null; settings?: Settings | null }
  | { id: number; op: 'syncShoal'; snapshot: ShoalOwnershipSnapshot }
  | { id: number; op: 'report'; params: UsageQueryParams; snapshot: ShoalOwnershipSnapshot | null }
  | { id: number; op: 'heatmap'; params: HeatmapQueryParams; snapshot: ShoalOwnershipSnapshot | null }
  | { id: number; op: 'day'; params: DayQueryParams; snapshot: ShoalOwnershipSnapshot | null }
  | { id: number; op: 'status'; includeForkDetails?: boolean }
  | { id: number; op: 'close' };

export type WorkerRpcResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: string };

const port = parentPort;
if (!port) {
  throw new Error('machineUsageWorker must be run inside a worker_threads Worker');
}

const initOpts = (workerData ?? {}) as MachineUsageEngineOptions;
const engine = new MachineUsageEngine(initOpts);

// Only serialize mutating ops (scan / rescan / syncShoal / close). Read queries (report / heatmap / day / status)
// run immediately even during scan AND shadow rescan (shadow builds in an independent DB while live db stays open!).
let writeQueue: Promise<void> = Promise.resolve();

function reply(id: number, result: unknown): void {
  port!.postMessage({ id, ok: true, result } satisfies WorkerRpcResponse);
}

function replyErr(id: number, e: unknown): void {
  port!.postMessage({
    id,
    ok: false,
    error: e instanceof Error ? e.message : String(e),
  } satisfies WorkerRpcResponse);
}

port.on('message', (req: WorkerRpcRequest) => {
  // Fast non-blocking read path (synchronous SQLite swap inside engine.rescan never yields while closed)
  if (req.op === 'report' || req.op === 'heatmap' || req.op === 'day' || req.op === 'status') {
    try {
      let result: unknown;
      if (req.op === 'report') result = engine.queryReport(req.params, req.snapshot);
      else if (req.op === 'heatmap') result = engine.queryHeatmap(req.params, req.snapshot);
      else if (req.op === 'day') result = engine.queryDay(req.params, req.snapshot);
      else result = engine.status(req.includeForkDetails);
      reply(req.id, result);
    } catch (e) {
      replyErr(req.id, e);
    }
    return;
  }

  writeQueue = writeQueue.then(async () => {
    try {
      let result: unknown;
      switch (req.op) {
        case 'scan':
          result = await engine.scan({ mode: req.mode, snapshot: req.snapshot, settings: req.settings });
          break;
        case 'rescan':
          result = await engine.rescan({ mode: req.mode, snapshot: req.snapshot, settings: req.settings });
          break;
        case 'syncShoal':
          engine.syncShoalSnapshot(req.snapshot);
          result = engine.status();
          break;
        case 'close':
          engine.close();
          reply(req.id, { ok: true });
          process.exit(0);
          return;
        default:
          throw new Error(`Unknown worker op: ${(req as { op?: string }).op}`);
      }
      reply(req.id, result);
    } catch (e) {
      replyErr(req.id, e);
    }
  });
});
