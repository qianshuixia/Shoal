import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, type ChildProcess } from 'node:child_process';
import type { AgentKind, CockpitLockView } from '../shared/protocol.ts';
import { canonicalPath, sha256Hex } from './cockpitConfig.ts';

export type RepoLockPhase = 'preparing' | 'running';
export type RepoLockState = 'held' | 'tainted';

export interface PersistedRepoLock {
  version: 1;
  lockKey: string;
  lockKeyHash: string;
  runId: string;
  phase: RepoLockPhase;
  state: RepoLockState;
  acquiredAt: number;
  pid?: number;
  pgid?: number;
  startedAt?: number;
  label?: string;
  taintReason?: string;
}

export class CockpitLockError extends Error {
  status: number;
  code: string;
  lock?: CockpitLockView;
  constructor(status: number, message: string, code: string, lock?: CockpitLockView) {
    super(message);
    this.status = status;
    this.code = code;
    this.lock = lock;
  }
}

// ---- Atomic filesystem helpers ----

export function atomicWriteJsonFile(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const payload = JSON.stringify(data, null, 2);
  try {
    fs.writeFileSync(tmp, payload, 'utf8');
    fs.renameSync(tmp, filePath);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch { /* ignore */ }
    throw e;
  }
}

/**
 * Atomically publishes a complete JSON file only if `filePath` does not already exist.
 * Uses `writeFileSync(tmp)` + `fs.linkSync(tmp, filePath)` so `filePath` is never observed half-written.
 * Returns `true` if created, `false` if `filePath` already existed.
 */
export function atomicCreateJsonFile(filePath: string, data: unknown): boolean {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const payload = JSON.stringify(data, null, 2);
  try {
    fs.writeFileSync(tmp, payload, 'utf8');
    try {
      fs.linkSync(tmp, filePath);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') return false;
      if (code === 'EXDEV' || code === 'EPERM' || code === 'ENOSYS' || code === 'ENOTSUP') {
        // Fallback on filesystems without hard-link support
        try {
          const fd = fs.openSync(filePath, 'wx');
          try {
            fs.writeSync(fd, payload, 0, 'utf8');
          } finally {
            fs.closeSync(fd);
          }
          return true;
        } catch (err2) {
          if ((err2 as NodeJS.ErrnoException).code === 'EEXIST') return false;
          throw err2;
        }
      }
      throw err;
    }
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch { /* ignore */ }
  }
}

// ---- Canonical repository key (realpath + git worktree commondir + extra_paths) ----

function findGitCommonDir(startDir: string): string | null {
  let cur = startDir;
  for (let depth = 0; depth < 16; depth++) {
    const dotGit = path.join(cur, '.git');
    try {
      const st = fs.lstatSync(dotGit);
      if (st.isDirectory()) {
        return canonicalPath(dotGit);
      }
      if (st.isFile()) {
        const text = fs.readFileSync(dotGit, 'utf8');
        const m = /^gitdir:\s*(.+)$/im.exec(text);
        if (m && m[1]) {
          const gitDir = path.resolve(cur, m[1].trim());
          const commonFile = path.join(gitDir, 'commondir');
          try {
            if (fs.existsSync(commonFile)) {
              const rel = fs.readFileSync(commonFile, 'utf8').trim();
              if (rel) return canonicalPath(path.resolve(gitDir, rel));
            }
          } catch { /* fall back to gitDir */ }
          return canonicalPath(gitDir);
        }
      }
    } catch {
      // Not here; walk up
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

export function resolveCanonicalRepoKey(
  dirPath: string,
  aliasToPrimaryPath?: ReadonlyMap<string, string>,
): string {
  let canon = canonicalPath(dirPath);
  if (aliasToPrimaryPath) {
    const mapped = aliasToPrimaryPath.get(canon);
    if (mapped) canon = mapped;
  }
  const gitCommon = findGitCommonDir(canon);
  if (gitCommon) return `git:${gitCommon}`;
  return `dir:${canon}`;
}

export function isStrictReadOnlySession(agent: AgentKind, readOnly?: boolean): boolean {
  if (!readOnly) return false;
  return agent === 'claude' || agent === 'codex' || agent === 'fake';
}

// ---- Process tree termination & exit confirmation ----

export interface ProcessTreeConfirmResult {
  confirmed: boolean;
  reason?: string;
}

function isPosixGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

export function killProcessTree(pid: number, detachedPosix: boolean, force = false): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve();
  if (process.platform === 'win32') {
    return new Promise(resolve => {
      execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 3000 }, () => resolve());
    });
  }
  try {
    process.kill(detachedPosix ? -pid : pid, force ? 'SIGKILL' : 'SIGTERM');
  } catch { /* already gone */ }
  return Promise.resolve();
}

/**
 * Unified exit confirmation used by ALL exclusive script exit paths (normal exit, non-zero exit, timeout, shutdown).
 * - POSIX (detached process group): verifies child exited AND `process.kill(-pgid, 0)` returns `ESRCH`.
 * - Windows: on timeout kills tree with `taskkill /T /F` while root is alive, then confirms child `close`/`exit`.
 */
export async function confirmProcessTreeExited(opts: {
  child: ChildProcess;
  pid: number;
  detachedPosix: boolean;
  childClosed: () => boolean;
  waitChildClose: (timeoutMs: number) => Promise<boolean>;
  forceKill: boolean;
  confirmTimeoutMs?: number;
}): Promise<ProcessTreeConfirmResult> {
  const { pid, detachedPosix, childClosed, waitChildClose, forceKill } = opts;
  const totalBudgetMs = opts.confirmTimeoutMs ?? 5000;
  const deadline = Date.now() + totalBudgetMs;

  if (process.platform === 'win32') {
    if (forceKill && !childClosed()) {
      await killProcessTree(pid, false, true);
    }
    const remaining = Math.max(200, deadline - Date.now());
    const closed = childClosed() || (await waitChildClose(remaining));
    if (!closed) {
      return { confirmed: false, reason: 'Windows 子进程在强杀超时窗口内未确认退出' };
    }
    return { confirmed: true };
  }

  // POSIX process-group confirmation
  if (forceKill) {
    await killProcessTree(pid, detachedPosix, false);
    const softWait = Math.min(1500, Math.max(200, deadline - Date.now()));
    const closedSoft = childClosed() || (await waitChildClose(softWait));
    if (!closedSoft || (detachedPosix && isPosixGroupAlive(pid))) {
      await killProcessTree(pid, detachedPosix, true);
    }
  } else if (detachedPosix && isPosixGroupAlive(pid)) {
    // Root exited normally, but descendant processes remain in the process group -> terminate group before unlocking.
    await killProcessTree(pid, true, false);
    await new Promise(r => setTimeout(r, 1000));
    if (isPosixGroupAlive(pid)) {
      await killProcessTree(pid, true, true);
    }
  }

  while (Date.now() < deadline) {
    const closed = childClosed() || (await waitChildClose(Math.min(250, Math.max(50, deadline - Date.now()))));
    const groupGone = !detachedPosix || !isPosixGroupAlive(pid);
    if (closed && groupGone) return { confirmed: true };
    if (Date.now() + 300 >= deadline && detachedPosix && isPosixGroupAlive(pid)) {
      await killProcessTree(pid, true, true);
    }
    await new Promise(r => setTimeout(r, 100));
  }
  const finalClosed = childClosed();
  const finalGroupGone = !detachedPosix || !isPosixGroupAlive(pid);
  if (finalClosed && finalGroupGone) return { confirmed: true };
  return { confirmed: false, reason: 'POSIX 进程组在超时窗口内仍有存活子进程，已保持锁污染' };
}

// ---- Persistent bidirectional LockManager ----

export interface ActiveSessionRef {
  sessionId: string;
  lockKey: string;
  agent: AgentKind;
  readOnly?: boolean;
}

export class CockpitLockManager {
  private readonly locksDir: string;
  private readonly locksByKey = new Map<string, PersistedRepoLock>();
  private readonly locksByHash = new Map<string, PersistedRepoLock>();
  private activeScriptRunId: string | null = null;
  private currentAliases = new Map<string, string>();
  // Retains alias mappings bound to active locks or live/closing sessions across config hot-reloads
  private readonly pinnedAliases = new Map<string, string>();
  private getActiveSessions: () => readonly ActiveSessionRef[];

  constructor(opts: {
    stateDir: string;
    initialAliases?: ReadonlyMap<string, string>;
    getActiveSessions?: () => readonly ActiveSessionRef[];
  }) {
    this.locksDir = path.join(opts.stateDir, 'cockpit', 'locks');
    if (opts.initialAliases) this.currentAliases = new Map(opts.initialAliases);
    this.getActiveSessions = opts.getActiveSessions ?? (() => []);
    this.loadLocksFromDisk();
  }

  setSessionProvider(fn: () => readonly ActiveSessionRef[]): void {
    this.getActiveSessions = fn;
  }

  private effectiveAliases(): Map<string, string> {
    if (this.pinnedAliases.size === 0) return this.currentAliases;
    const merged = new Map(this.currentAliases);
    for (const [k, v] of this.pinnedAliases) {
      if (!merged.has(k)) merged.set(k, v);
    }
    return merged;
  }

  resolveRepoKey(dirPath: string): string {
    return resolveCanonicalRepoKey(dirPath, this.effectiveAliases());
  }

  /** Pins any alias entries currently associated with active locks or live/closing sessions before updating aliases. */
  updateAliases(nextAliases: ReadonlyMap<string, string>): void {
    const activeLockKeys = new Set<string>();
    for (const k of this.locksByKey.keys()) activeLockKeys.add(k);
    for (const s of this.getActiveSessions()) {
      if (!isStrictReadOnlySession(s.agent, s.readOnly)) activeLockKeys.add(s.lockKey);
    }

    // Preserve old aliases whose primary target corresponds to an active lock or live/closing session
    const prevEffective = this.effectiveAliases();
    const nextPinned = new Map<string, string>();
    for (const [aliasCanon, primaryCanon] of prevEffective) {
      if (nextAliases.has(aliasCanon)) continue;
      const primaryKey = resolveCanonicalRepoKey(primaryCanon);
      if (activeLockKeys.has(primaryKey)) {
        nextPinned.set(aliasCanon, primaryCanon);
      }
    }
    this.pinnedAliases.clear();
    for (const [k, v] of nextPinned) this.pinnedAliases.set(k, v);
    this.currentAliases = new Map(nextAliases);
  }

  private pruneReleasedPinnedAliases(): void {
    if (this.pinnedAliases.size === 0) return;
    const activeLockKeys = new Set<string>();
    for (const k of this.locksByKey.keys()) activeLockKeys.add(k);
    for (const s of this.getActiveSessions()) {
      if (!isStrictReadOnlySession(s.agent, s.readOnly)) activeLockKeys.add(s.lockKey);
    }
    for (const [aliasCanon, primaryCanon] of [...this.pinnedAliases]) {
      const primaryKey = resolveCanonicalRepoKey(primaryCanon);
      if (!activeLockKeys.has(primaryKey)) this.pinnedAliases.delete(aliasCanon);
    }
  }

  private loadLocksFromDisk(): void {
    this.locksByKey.clear();
    this.locksByHash.clear();
    if (!fs.existsSync(this.locksDir)) return;
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(this.locksDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of ents) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
      const full = path.join(this.locksDir, ent.name);
      try {
        const parsed = JSON.parse(fs.readFileSync(full, 'utf8')) as PersistedRepoLock;
        if (parsed && typeof parsed.lockKey === 'string' && typeof parsed.lockKeyHash === 'string' && typeof parsed.runId === 'string') {
          this.locksByKey.set(parsed.lockKey, parsed);
          this.locksByHash.set(parsed.lockKeyHash, parsed);
        }
      } catch {
        // Corrupt lock file: synthesize a tainted sentinel using the filename hash so it never silently fails open
        const hash = ent.name.replace(/\.json$/, '');
        const sentinel: PersistedRepoLock = {
          version: 1,
          lockKey: `corrupt:${hash}`,
          lockKeyHash: hash,
          runId: 'unknown',
          phase: 'running',
          state: 'tainted',
          acquiredAt: Date.now(),
          taintReason: '锁文件损坏，请人工核查后释放',
        };
        this.locksByKey.set(sentinel.lockKey, sentinel);
        this.locksByHash.set(hash, sentinel);
      }
    }
  }

  listLocks(): PersistedRepoLock[] {
    return [...this.locksByKey.values()];
  }

  listLockViews(): CockpitLockView[] {
    return [...this.locksByKey.values()].map(l => ({
      lockKeyHash: l.lockKeyHash,
      runId: l.runId,
      phase: l.phase,
      state: l.state,
      acquiredAt: l.acquiredAt,
      ...(l.label ? { label: l.label } : {}),
    }));
  }

  getLockByRunId(runId: string): PersistedRepoLock | undefined {
    for (const l of this.locksByKey.values()) {
      if (l.runId === runId) return l;
    }
    return undefined;
  }

  getLockByHash(hash: string): PersistedRepoLock | undefined {
    return this.locksByHash.get(hash);
  }

  isGlobalSlotBusy(): boolean {
    return this.activeScriptRunId !== null;
  }

  getActiveScriptRunId(): string | null {
    return this.activeScriptRunId;
  }

  tryAcquireGlobalSlot(runId: string): boolean {
    if (this.activeScriptRunId !== null && this.activeScriptRunId !== runId) return false;
    this.activeScriptRunId = runId;
    return true;
  }

  releaseGlobalSlot(runId: string): void {
    if (this.activeScriptRunId === runId) this.activeScriptRunId = null;
  }

  private hasBlockingSession(lockKey: string): ActiveSessionRef | null {
    for (const s of this.getActiveSessions()) {
      if (isStrictReadOnlySession(s.agent, s.readOnly)) continue;
      if (s.lockKey === lockKey) return s;
    }
    return null;
  }

  /**
   * Synchronous atomic check + acquisition for exclusive scripts (global slot + memory/disk lock + live/closing sessions).
   */
  tryAcquireExclusiveLock(opts: {
    lockKey: string;
    runId: string;
    label?: string;
    now?: number;
  }): PersistedRepoLock {
    if (this.activeScriptRunId !== null && this.activeScriptRunId !== opts.runId) {
      throw new CockpitLockError(409, '全局后台脚本槽位正忙，请稍后重试', 'runner-busy');
    }
    const existing = this.locksByKey.get(opts.lockKey);
    if (existing) {
      const msg =
        existing.state === 'tainted'
          ? `目标仓库存在待人工核查的污染锁（Run ${existing.runId}），请先在桌面端核查释放`
          : `目标仓库正被后台独占任务 ${existing.runId} 锁定`;
      throw new CockpitLockError(409, msg, 'repo-locked-by-run', {
        lockKeyHash: existing.lockKeyHash,
        runId: existing.runId,
        phase: existing.phase,
        state: existing.state,
        acquiredAt: existing.acquiredAt,
        ...(existing.label ? { label: existing.label } : {}),
      });
    }
    const blocking = this.hasBlockingSession(opts.lockKey);
    if (blocking) {
      throw new CockpitLockError(
        409,
        `目标仓库存在存活或退出中的交互会话（${blocking.agent}），独占写脚本已拒绝启动以防踩踏`,
        'repo-locked-by-session',
      );
    }

    const lockKeyHash = sha256Hex(opts.lockKey).slice(0, 24);
    const lockFile = path.join(this.locksDir, `${lockKeyHash}.json`);
    const record: PersistedRepoLock = {
      version: 1,
      lockKey: opts.lockKey,
      lockKeyHash,
      runId: opts.runId,
      phase: 'preparing',
      state: 'held',
      acquiredAt: opts.now ?? Date.now(),
      ...(opts.label ? { label: opts.label } : {}),
    };
    const created = atomicCreateJsonFile(lockFile, record);
    if (!created) {
      throw new CockpitLockError(409, '目标仓库锁文件已存在，请刷新后重试', 'repo-locked-by-run');
    }
    this.activeScriptRunId = opts.runId;
    this.locksByKey.set(opts.lockKey, record);
    this.locksByHash.set(lockKeyHash, record);
    return record;
  }

  /** Must be called synchronously BEFORE `spawn()` on every exclusive script launch path (both trigger & approval). */
  promoteLockToRunning(lockKey: string, runId: string, meta?: { pid?: number; pgid?: number; startedAt?: number }): PersistedRepoLock | null {
    const cur = this.locksByKey.get(lockKey);
    if (!cur || cur.runId !== runId) return null;
    const next: PersistedRepoLock = {
      ...cur,
      phase: 'running',
      ...(meta?.pid !== undefined ? { pid: meta.pid } : {}),
      ...(meta?.pgid !== undefined ? { pgid: meta.pgid } : {}),
      startedAt: meta?.startedAt ?? cur.startedAt ?? Date.now(),
    };
    const lockFile = path.join(this.locksDir, `${cur.lockKeyHash}.json`);
    atomicWriteJsonFile(lockFile, next);
    this.locksByKey.set(lockKey, next);
    this.locksByHash.set(cur.lockKeyHash, next);
    return next;
  }

  markLockTainted(lockKey: string, reason: string, releaseGlobalSlotRunId?: string): PersistedRepoLock | null {
    const cur = this.locksByKey.get(lockKey);
    if (!cur) return null;
    const next: PersistedRepoLock = {
      ...cur,
      state: 'tainted',
      taintReason: reason,
    };
    const lockFile = path.join(this.locksDir, `${cur.lockKeyHash}.json`);
    try {
      atomicWriteJsonFile(lockFile, next);
    } catch { /* keep tainted in memory regardless */ }
    this.locksByKey.set(lockKey, next);
    this.locksByHash.set(cur.lockKeyHash, next);
    if (releaseGlobalSlotRunId) this.releaseGlobalSlot(releaseGlobalSlotRunId);
    return next;
  }

  releaseExclusiveLock(lockKey: string, runId?: string): boolean {
    const cur = this.locksByKey.get(lockKey);
    if (!cur) return false;
    if (runId !== undefined && cur.runId !== runId) return false;
    const lockFile = path.join(this.locksDir, `${cur.lockKeyHash}.json`);
    try {
      fs.unlinkSync(lockFile);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    this.locksByKey.delete(lockKey);
    this.locksByHash.delete(cur.lockKeyHash);
    this.releaseGlobalSlot(cur.runId);
    this.pruneReleasedPinnedAliases();
    return true;
  }

  /** Desktop-only manual release for tainted or orphaned locks with no live managed child process. */
  forceReleaseLockByHash(lockKeyHash: string, isManagedRunActive: (runId: string) => boolean): PersistedRepoLock {
    const cur = this.locksByHash.get(lockKeyHash);
    if (!cur) {
      throw new CockpitLockError(404, '未找到对应的仓库锁记录', 'lock-not-found');
    }
    if (isManagedRunActive(cur.runId)) {
      throw new CockpitLockError(409, `锁关联的后台进程（Run ${cur.runId}）仍在运行，不能强制释放`, 'lock-active');
    }
    this.releaseExclusiveLock(cur.lockKey);
    return cur;
  }

  /** O(1) pure-memory hot-path guard invoked by SessionManager.spawn/enqueue/deliver/input. */
  checkRepoAccessForSession(
    dirPath: string,
    opts?: { agent?: AgentKind; readOnly?: boolean; cachedLockKey?: string },
  ): { allowed: true; lockKey: string } | { allowed: false; lockKey: string; lock: PersistedRepoLock; message: string } {
    const lockKey = opts?.cachedLockKey ?? this.resolveRepoKey(dirPath);
    if (opts?.agent && isStrictReadOnlySession(opts.agent, opts.readOnly)) {
      return { allowed: true, lockKey };
    }
    const lock = this.locksByKey.get(lockKey);
    if (!lock) return { allowed: true, lockKey };
    const message =
      lock.state === 'tainted'
        ? `该仓库存在待核查的污染锁（Run ${lock.runId}），请先在驾驶舱核查释放后再操作会话`
        : `该仓库正被后台独占任务 ${lock.runId} 锁定，暂禁止写入会话`;
    return { allowed: false, lockKey, lock, message };
  }
}
