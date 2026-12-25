import type { execFile as ExecFile } from 'node:child_process';
import os from 'node:os';
import pty from 'node-pty';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KILL_AHEAD_MS, killConptyTree } from './conptyKill.ts';

const powershell = vi.hoisted(() => ({ hangs: false, runs: 0 }));
const taskkill = vi.hoisted(() => ({ hangs: false }));
vi.mock('node:child_process', async importOriginal => {
  const real = await importOriginal<typeof import('node:child_process')>();
  const execFile = ((file: string, args: string[], ...rest: [object, () => void]) => {
    if (file === 'powershell.exe') powershell.runs++;
    return (file === 'powershell.exe' ? powershell : taskkill).hangs
      ? real.execFile(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], ...rest)
      : real.execFile(file, args, ...rest);
  }) as unknown as typeof ExecFile;
  return { ...real, execFile };
});

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const shell = () => ({ proc: pty.spawn('cmd.exe', ['/d', '/k'], { cwd: os.tmpdir(), cols: 80, rows: 24 }), startedAt: Date.now() });
/** Calls back when the shell itself is gone (`onExit` also waits for its output to be read). */
const onShellExit = (proc: pty.IPty, cb: () => void) => {
  const agent = (proc as unknown as { _agent: { _$onProcessExit(code: number): void } })._agent;
  const report = agent._$onProcessExit;
  agent._$onProcessExit = code => { cb(); report.call(agent, code); };
};
/** Number of other shells still running as each one is reported gone. */
const watchExits = (procs: pty.IPty[]) => {
  const left: number[] = [];
  for (const proc of procs) onShellExit(proc, () => left.push(procs.filter(p => p !== proc && isAlive(p.pid)).length));
  return left;
};

// The server exits 12 s after a shutdown request whether or not the sessions are gone (server/main.ts).
describe.runIf(process.platform === 'win32')('killConptyTree within the shutdown limit', () => {
  afterEach(() => { powershell.hangs = taskkill.hangs = false; });

  it('leaves a shell alone until notBefore, and then ends it right away', async () => {
    const s = shell();
    await new Promise(r => setTimeout(r, 1000));
    const notBefore = Date.now() + KILL_AHEAD_MS;
    let exitedAt = 0;
    onShellExit(s.proc, () => { exitedAt = Date.now(); });
    await killConptyTree(s.proc, s.startedAt, notBefore);
    expect(exitedAt).toBeGreaterThanOrEqual(notBefore - 20);
    expect(exitedAt - notBefore).toBeLessThan(900);
  }, 20_000);

  it('still ends every shell in time, one by one, when PowerShell hangs', async () => {
    const shells = Array.from({ length: 16 }, shell);
    await new Promise(r => setTimeout(r, 1500));
    const left = watchExits(shells.map(s => s.proc));
    powershell.hangs = true;
    powershell.runs = 0;
    const started = Date.now();
    await Promise.all(shells.map(s => killConptyTree(s.proc, s.startedAt)));
    expect(Date.now() - started).toBeLessThan(11_000);
    expect(left).toEqual(shells.map((_, i) => shells.length - 1 - i));
    expect(powershell.runs).toBe(1); // not tried again while it is known to hang
  }, 30_000);

  it('ends young sessions within the last second even when taskkill hangs too', async () => {
    const shells = [shell(), shell(), shell()];
    await new Promise(r => setTimeout(r, 1000));
    const left = watchExits(shells.map(s => s.proc));
    powershell.hangs = taskkill.hangs = true;
    const notBefore = Date.now() + KILL_AHEAD_MS;
    await Promise.all(shells.map(s => killConptyTree(s.proc, s.startedAt, notBefore)));
    expect(Date.now()).toBeGreaterThanOrEqual(notBefore + 700); // taskkill was tried
    expect(Date.now()).toBeLessThan(notBefore + 1500); // 0.8 s on an idle machine, 2.5 s without the cut-off
    expect(left).toEqual([2, 1, 0]);
  }, 20_000);
});
