import { execFile } from 'node:child_process';
import type pty from 'node-pty';

// Ends ConPTY sessions on Windows. Two node-pty 1.1.0 defects shape this file:
// - `kill()` looks the console up by the shell's old PID, which Windows may already have handed to another process, and
//   then kills everything attached to that process's console.
// - Each exited ConPTY is dropped from a native table on that shell's own thread, without a lock (upstream added a mutex
//   in 1.2). Shells dying at the same moment corrupt the table and take the whole process down with 0xC0000005.

type Agent = { exitCode?: number; _$onProcessExit(code: number): void; _getConsoleProcessList?: () => Promise<number[]> };
type Proc = { ppid: number; created: number };
type ProcList = { at: number; procs: Map<number, Proc> };

const agentOf = (proc: pty.IPty) => (proc as unknown as { _agent?: Agent })._agent;

/** Closes a ConPTY whose shell is already dead; only the handles are released, no other process is looked up or killed. */
export function closeDeadConpty(proc: pty.IPty): void {
  const agent = agentOf(proc);
  if (typeof agent?._getConsoleProcessList === 'function') agent._getConsoleProcessList = () => Promise.resolve([]);
  proc.kill();
}

// The server (and the desktop shell waiting for it) allows a shutdown 12 s in all, so a PowerShell that hangs may only
// cost LIST_MS once, and `taskkill` (about 0.6 s per session, one after another) stops being used after TREE_KILL_MS.
// A young claude is only ended 1 s before that limit, which leaves time for a single one, cut off after LATE_TASKKILL_MS.
const LIST_MS = 3000;
const LIST_RETRY_MS = 15_000;
const TREE_KILL_MS = 6000;
const LATE_TREE_KILL_MS = 100;
const LATE_TASKKILL_MS = 800;

const LIST_PROCESSES = 'Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | ForEach-Object { '
  + 'if ($_.CreationDate) { "$($_.ProcessId) $($_.ParentProcessId) $(([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds())" } }';

function runProcessList(): Promise<ProcList | null> {
  return new Promise(resolve => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', LIST_PROCESSES], { windowsHide: true, timeout: LIST_MS, maxBuffer: 8 << 20 }, (err, out) => {
      const procs = new Map<number, Proc>();
      for (const m of String(out).matchAll(/^(\d+) (\d+) (\d+)\r?$/gm)) procs.set(Number(m[1]), { ppid: Number(m[2]), created: Number(m[3]) });
      // Our own process is always listed, so without it the output cannot be trusted
      const ok = !err && procs.has(process.pid);
      if (!ok) {
        listBrokenUntil = Date.now() + LIST_RETRY_MS;
        console.warn('[kill] cannot list processes, falling back to taskkill', err?.message.split('\n')[0] ?? '');
      }
      resolve(ok ? { at: Date.now(), procs } : null);
    });
  });
}

// One listing runs at a time (it takes about a second); whoever asks meanwhile shares the next one, so that a list is
// never older than the request for it.
let listBrokenUntil = 0;
let running: Promise<unknown> = Promise.resolve();
let next: Promise<ProcList | null> | null = null;
function listProcesses(): Promise<ProcList | null> {
  return next ??= running.then(() => {
    next = null;
    const list = Date.now() < listBrokenUntil ? Promise.resolve(null) : runProcessList();
    running = list;
    return list;
  });
}

/**
 * Adds to `known` (PID -> creation time) every process descending from it. A process keeps its parent's PID after the
 * parent is gone, so for a parent that has died only children created up to `diedBy` are really its own.
 */
export function addDescendants(known: Map<number, number>, procs: Map<number, Proc>, diedBy: number): void {
  const children = new Map<number, [number, Proc][]>();
  for (const [pid, p] of procs) {
    const siblings = children.get(p.ppid);
    if (siblings) siblings.push([pid, p]);
    else children.set(p.ppid, [[pid, p]]);
  }
  for (const [pid, created] of known) { // also visits the entries added on the way
    const alive = procs.get(pid)?.created === created;
    for (const [child, p] of children.get(pid) ?? []) {
      if (!known.has(child) && p.created >= created && (alive || p.created <= diedBy)) known.set(child, p.created);
    }
  }
}

function terminate(pid: number): void {
  try {
    process.kill(pid);
  } catch { /* already gone */ }
}

const sleep = (ms: number) => new Promise<null>(resolve => { setTimeout(resolve, ms, null); });

const FRESH_MS = 2000;
/** How long before `notBefore` to call `killConptyTree`: by then the process list is ready, or known to have failed. */
export const KILL_AHEAD_MS = LIST_MS;
let turn: Promise<void> = Promise.resolve();

/**
 * Ends a ConPTY session together with every process it started. `startedAt` is when the shell was spawned (ms); it is
 * left running until `notBefore`.
 */
export async function killConptyTree(proc: pty.IPty, startedAt: number, notBefore = 0): Promise<void> {
  const requested = Date.now();
  const late = notBefore > requested;
  const agent = agentOf(proc)!;
  const shell = proc.pid;
  let diedAt = agent.exitCode === undefined ? 0 : Date.now();
  const exited = new Promise<void>(resolve => {
    if (diedAt) return resolve();
    const onProcessExit = agent._$onProcessExit;
    agent._$onProcessExit = code => {
      diedAt ||= Date.now();
      onProcessExit.call(agent, code);
      resolve();
    };
  });
  const exitedWithin = (ms: number) => new Promise<void>(resolve => {
    const timer = setTimeout(resolve, ms);
    void exited.then(() => { clearTimeout(timer); resolve(); });
  });

  // Taken right away: once the shell is gone, whatever its dead children had started can no longer be traced back to it.
  // A shell that exits by itself before this list is ready still slips through, as it does with `taskkill /T`.
  let before = await Promise.race([listProcesses(), sleep(late ? notBefore - requested : LIST_MS)]);
  // The shell was created just before `startedAt` was read
  const known = new Map([[shell, (!diedAt && before?.procs.get(shell)?.created) || startedAt - 1000]]);
  if (before) addDescendants(known, before.procs, diedAt || before.at);

  const terminateListed = (list: ProcList) => {
    for (const [pid, created] of known) if (pid !== shell && list.procs.get(pid)?.created === created) terminate(pid);
  };

  // While there is time for another list, take it: the last one should still be fresh when the shell is ended
  const took = Date.now() - requested;
  while (before && !diedAt && notBefore - Date.now() > took) {
    const again = await Promise.race([listProcesses(), sleep(notBefore - Date.now())]);
    if (!again) break;
    before = again;
    addDescendants(known, again.procs, diedAt || again.at);
  }
  if (notBefore > Date.now()) await Promise.race([sleep(notBefore - Date.now()), exited]);

  const mine = turn.then(async () => {
    if (!diedAt) {
      if (before) {
        terminate(shell);
        // After a long wait for this turn a PID may have changed hands; those are left to the check below
        if (Date.now() - before.at < FRESH_MS) terminateListed(before);
      } else if (Date.now() > (late ? notBefore + LATE_TREE_KILL_MS : requested + TREE_KILL_MS)) {
        terminate(shell); // out of time: hidden children may stay, but every shell still ends, one at a time
      } else {
        await new Promise<void>(resolve => {
          execFile('taskkill.exe', ['/PID', String(shell), '/T', '/F'], { windowsHide: true, timeout: late ? LATE_TASKKILL_MS : 2500 }, () => resolve());
        });
        if (!diedAt) terminate(shell); // `taskkill` hung or failed
      }
      await exitedWithin(1000);
    }
    try {
      closeDeadConpty(proc); // if the shell is somehow still alive, this is what ends it
    } catch (e) {
      console.warn('[kill]', (e as Error).message);
    }
    await exitedWithin(1000);
  });
  turn = mine;
  await mine;

  // What was started after the first list, or survived a shell that exited on its own while waiting
  const after = await Promise.race([listProcesses(), sleep(LIST_MS)]);
  if (!after) return;
  addDescendants(known, after.procs, diedAt || after.at);
  terminateListed(after);
}
