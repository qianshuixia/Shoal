import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CockpitConnectorManager } from './cockpitConnectors.ts';
import { canonicalPath } from './cockpitConfig.ts';
import { CockpitLockManager, resolveCanonicalRepoKey } from './cockpitLock.ts';

const tmpDirs: string[] = [];
function mkTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-cockpit-lock-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('cockpitLock', () => {
  it('merges git repo, git worktree, and extra_paths alias into one canonical lock key', () => {
    const dir = mkTmp();
    const mainRepo = path.join(dir, 'main-repo');
    const gitCommon = path.join(mainRepo, '.git');
    const wtMeta = path.join(gitCommon, 'worktrees', 'wt1');
    const wtDir = path.join(dir, 'wt-dir');
    const aliasDir = path.join(dir, 'alias-dir');
    fs.mkdirSync(wtMeta, { recursive: true });
    fs.mkdirSync(wtDir, { recursive: true });
    fs.mkdirSync(aliasDir, { recursive: true });
    fs.writeFileSync(path.join(wtDir, '.git'), `gitdir: ${wtMeta}\n`, 'utf8');
    fs.writeFileSync(path.join(wtMeta, 'commondir'), '../..\n', 'utf8');

    const aliases = new Map([[canonicalPath(aliasDir), canonicalPath(mainRepo)]]);
    const kMain = resolveCanonicalRepoKey(mainRepo, aliases);
    const kWt = resolveCanonicalRepoKey(wtDir, aliases);
    const kAlias = resolveCanonicalRepoKey(aliasDir, aliases);

    expect(kMain).toBe(kWt);
    expect(kAlias).toBe(kMain);
  });

  it('enforces bidirectional mutual exclusion between exclusive runs and live/closing sessions + preserves aliases across hot-reload', () => {
    const stateDir = mkTmp();
    const repo = path.join(stateDir, 'repo');
    const alias = path.join(stateDir, 'alias');
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(alias, { recursive: true });

    const initialAliases = new Map([
      [resolveCanonicalRepoKey(alias).replace(/^dir:/, ''), resolveCanonicalRepoKey(repo).replace(/^dir:/, '')],
    ]);
    let sessions: Array<{ sessionId: string; lockKey: string; agent: string; readOnly?: boolean }> = [];
    const mgr = new CockpitLockManager({
      stateDir,
      initialAliases,
      getActiveSessions: () => sessions,
    });

    const key = mgr.resolveRepoKey(repo);
    expect(mgr.resolveRepoKey(alias)).toBe(key);

    // 1) Active non-readOnly session blocks exclusive script acquisition
    sessions = [{ sessionId: 's1', lockKey: key, agent: 'codex', readOnly: false }];
    expect(() => mgr.tryAcquireExclusiveLock({ lockKey: key, runId: 'r1' })).toThrow(/交互会话/);

    // 2) agy marked readOnly still blocks (not strict read-only)
    sessions = [{ sessionId: 's2', lockKey: key, agent: 'agy', readOnly: true }];
    expect(() => mgr.tryAcquireExclusiveLock({ lockKey: key, runId: 'r1' })).toThrow(/交互会话/);

    // 3) Strict read-only claude role does NOT block exclusive lock
    sessions = [{ sessionId: 's3', lockKey: key, agent: 'claude', readOnly: true }];
    const lock = mgr.tryAcquireExclusiveLock({ lockKey: key, runId: 'r1', label: 'repo' });
    expect(lock.phase).toBe('preparing');
    expect(lock.state).toBe('held');

    // 4) Hot-reload removes alias while lock is held -> alias still resolves to locked key!
    mgr.updateAliases(new Map());
    expect(mgr.checkRepoAccessForSession(alias, { agent: 'codex' }).allowed).toBe(false);
    expect(mgr.checkRepoAccessForSession(repo, { agent: 'claude', readOnly: true }).allowed).toBe(true);

    // 5) Promote to running and taint -> persists across reload; manual release works when no active child
    mgr.promoteLockToRunning(key, 'r1', { pid: 99999 });
    mgr.markLockTainted(key, 'timeout', 'r1');

    const reloaded = new CockpitLockManager({ stateDir });
    expect(reloaded.listLocks()).toHaveLength(1);
    expect(reloaded.listLocks()[0]).toMatchObject({ runId: 'r1', phase: 'running', state: 'tainted' });
    expect(() => reloaded.forceReleaseLockByHash(lock.lockKeyHash, () => true)).toThrow(/仍在运行/);
    reloaded.forceReleaseLockByHash(lock.lockKeyHash, () => false);
    expect(reloaded.listLocks()).toHaveLength(0);
  });
});

describe('cockpitConnectors', () => {
  it('runs connector v0 script, caches cards, and isolates failures/timeouts/oversized output as degraded cards', async () => {
    const stateDir = mkTmp();
    const okScript = path.join(stateDir, 'ok.mjs');
    const failScript = path.join(stateDir, 'fail.mjs');
    const bigScript = path.join(stateDir, 'big.mjs');

    fs.writeFileSync(
      okScript,
      `process.stdout.write(JSON.stringify({ version: 0, ttlSec: 60, cards: [{ id: 'c1', title: 'Growth', summary: 'Ready', metrics: [{ label: 'Live', value: '56', tone: 'ok' }] }] }));`,
      'utf8',
    );
    fs.writeFileSync(failScript, `process.stderr.write('boom'); process.exit(2);`, 'utf8');
    fs.writeFileSync(bigScript, `process.stdout.write('x'.repeat(20000));`, 'utf8');

    const mgr = new CockpitConnectorManager({
      stateDir,
      configs: [
        {
          id: 'conn-ok',
          name: 'OK Connector',
          groupId: 'web',
          command: [process.execPath, okScript],
          timeoutMs: 5000,
          maxOutputBytes: 65536,
          cacheTtlSec: 60,
          enabled: true,
        },
        {
          id: 'conn-fail',
          name: 'Fail Connector',
          groupId: 'web',
          command: [process.execPath, failScript],
          timeoutMs: 5000,
          maxOutputBytes: 65536,
          cacheTtlSec: 60,
          enabled: true,
        },
        {
          id: 'conn-big',
          name: 'Big Connector',
          groupId: 'web',
          command: [process.execPath, bigScript],
          timeoutMs: 5000,
          maxOutputBytes: 4096,
          cacheTtlSec: 60,
          enabled: true,
        },
      ],
    });

    const statuses = await mgr.refreshAll({ force: true });
    expect(statuses.find(s => s.id === 'conn-ok')?.status).toBe('ok');
    expect(statuses.find(s => s.id === 'conn-fail')?.status).toBe('degraded');
    expect(statuses.find(s => s.id === 'conn-big')?.errorCode).toBe('output-too-large');

    const cards = mgr.getCards();
    expect(cards.some(c => c.id === 'c1' && !c.degraded)).toBe(true);
    expect(cards.filter(c => c.degraded)).toHaveLength(2);

    // Reload from disk cache preserves previous ok cards
    const reloaded = new CockpitConnectorManager({
      stateDir,
      configs: [
        {
          id: 'conn-ok',
          name: 'OK Connector',
          groupId: 'web',
          command: [process.execPath, failScript], // now fails
          timeoutMs: 5000,
          maxOutputBytes: 65536,
          cacheTtlSec: 60,
          enabled: true,
        },
      ],
    });
    expect(reloaded.getCards().some(c => c.id === 'c1')).toBe(true);
    await reloaded.refreshOne('conn-ok', { force: true });
    // Stale cached card + degraded card both present
    expect(reloaded.getCards().some(c => c.id === 'c1' && c.stale)).toBe(true);
    expect(reloaded.getCards().some(c => c.degraded)).toBe(true);
  });
});
