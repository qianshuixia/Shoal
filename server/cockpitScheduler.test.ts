import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCockpitConfig } from './cockpitConfig.ts';
import { CockpitLockManager, atomicCreateJsonFile } from './cockpitLock.ts';
import { CockpitRunManager } from './cockpitRuns.ts';
import { CockpitScheduler } from './cockpitScheduler.ts';

const tmpDirs: string[] = [];
function mkTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-cockpit-sched-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('cockpitScheduler (T1: misfire=skip sleep storm prevention)', () => {
  it('T1: jumping clock across 3 daily 09:00 slots (2026-06-01 08:59 -> 2026-06-03 09:30 Asia/Shanghai) triggers 0 runs and records missedCount === 3', () => {
    const stateDir = mkTmp();
    const dummyScript = path.join(stateDir, 'read.mjs');
    fs.writeFileSync(dummyScript, `process.stdout.write(JSON.stringify({ summary: 'ok' }));`, 'utf8');

    fs.writeFileSync(
      path.join(stateDir, 'cockpit.json'),
      JSON.stringify({
        version: 1,
        timezone: 'Asia/Shanghai',
        playbooks: [
          {
            id: 'daily-brief',
            name: 'Daily Brief',
            kind: 'script',
            riskLevel: 'read',
            command: [process.execPath, dummyScript],
          },
        ],
        schedules: [
          {
            id: 'morning-brief',
            name: 'Morning Brief',
            cron: '0 9 * * *',
            playbookId: 'daily-brief',
            misfirePolicy: 'skip',
            graceWindowSec: 60,
          },
        ],
      }),
      'utf8',
    );

    let clock = Date.parse('2026-06-01T08:59:00+08:00');
    const cfg = loadCockpitConfig(stateDir);
    const locks = new CockpitLockManager({ stateDir });
    const runs = new CockpitRunManager({
      stateDir,
      locks,
      getConfig: () => cfg,
      getProjects: () => [],
      now: () => clock,
    });

    let triggerCount = 0;
    const scheduler = new CockpitScheduler({
      stateDir,
      getConfig: () => cfg,
      hasValidSlotClaim: k => runs.hasValidSlotClaim(k),
      isGlobalSlotBusy: () => locks.isGlobalSlotBusy(),
      onTriggerSlot: (sched, slotKey, slotAt) => {
        triggerCount++;
        const runId = `run_${triggerCount}`;
        runs.tryClaimScheduleSlot(sched.id, slotKey, slotAt, runId);
        return { runId };
      },
      now: () => clock,
    });

    // First tick initializes cursor at 2026-06-01 08:59 +08:00
    expect(scheduler.tick(clock).triggered).toEqual([]);
    expect(triggerCount).toBe(0);

    // Simulate Windows sleep across 3 daily 09:00 slots (June 1, June 2, June 3)
    clock = Date.parse('2026-06-03T09:30:00+08:00');
    const res = scheduler.tick(clock);
    expect(res.triggered).toEqual([]);
    expect(triggerCount).toBe(0);

    const missed = scheduler.getMissed('morning-brief');
    expect(missed).not.toBeNull();
    expect(missed?.missedCount).toBe(3);
    expect(missed?.reason).toBe('misfire');
    expect(missed?.latestSlotKey).toBe('morning-brief:2026-06-03T09:00');

    // Subsequent ticks in the same minute do NOT double-count missed slots
    clock = Date.parse('2026-06-03T09:30:15+08:00');
    scheduler.tick(clock);
    expect(scheduler.getMissed('morning-brief')?.missedCount).toBe(3);
  });

  it('does not re-count an already claimed slot as missed after crash before cursor persistence, and records single past-grace slot', () => {
    const stateDir = mkTmp();
    const dummyScript = path.join(stateDir, 'read.mjs');
    fs.writeFileSync(dummyScript, `process.stdout.write(JSON.stringify({ summary: 'ok' }));`, 'utf8');
    fs.writeFileSync(
      path.join(stateDir, 'cockpit.json'),
      JSON.stringify({
        version: 1,
        timezone: 'Asia/Shanghai',
        playbooks: [{ id: 'p', name: 'P', kind: 'script', riskLevel: 'read', command: [process.execPath, dummyScript] }],
        schedules: [{ id: 's1', name: 'S1', cron: '0 9 * * *', playbookId: 'p', graceWindowSec: 30 }],
      }),
      'utf8',
    );

    let clock = Date.parse('2026-06-01T08:59:30+08:00');
    const cfg = loadCockpitConfig(stateDir);
    const locks = new CockpitLockManager({ stateDir });
    const runs = new CockpitRunManager({ stateDir, locks, getConfig: () => cfg, getProjects: () => [], now: () => clock });

    const sched1 = new CockpitScheduler({
      stateDir,
      getConfig: () => cfg,
      hasValidSlotClaim: k => runs.hasValidSlotClaim(k),
      isGlobalSlotBusy: () => false,
      onTriggerSlot: () => null,
      now: () => clock,
    });
    sched1.tick(clock);

    // Simulate claim + run.json persisted for 09:00 before cursor persisted
    const slotKey = 's1:2026-06-01T09:00';
    runs.tryClaimScheduleSlot('s1', slotKey, Date.parse('2026-06-01T09:00:00+08:00'), 'run_existing');
    runs.saveRun({
      version: 1,
      runId: 'run_existing',
      playbookId: 'p',
      playbookName: 'P',
      kind: 'script',
      riskLevel: 'read',
      lockMode: 'none',
      trigger: { source: 'scheduler', actorId: 'scheduler', scheduleId: 's1', slotKey },
      params: {},
      status: 'succeeded',
      createdAt: clock,
    });

    // Restart and advance past June 1 & June 2 09:00 -> June 1 was already claimed, only June 2 counts as missed
    clock = Date.parse('2026-06-02T09:10:00+08:00');
    const sched2 = new CockpitScheduler({
      stateDir,
      getConfig: () => cfg,
      hasValidSlotClaim: k => runs.hasValidSlotClaim(k),
      isGlobalSlotBusy: () => false,
      onTriggerSlot: () => null,
      now: () => clock,
    });
    sched2.tick(clock);
    expect(sched2.getMissed('s1')?.missedCount).toBe(1);
    expect(sched2.getMissed('s1')?.latestSlotKey).toBe('s1:2026-06-02T09:00');

    // Single slot past grace window (30s) without hitting sleep jump threshold (120s): 08:59:50 -> 09:00:45 (55s elapsed, 45s past 09:00)
    const dir2 = mkTmp();
    fs.copyFileSync(path.join(stateDir, 'cockpit.json'), path.join(dir2, 'cockpit.json'));
    let clock2 = Date.parse('2026-06-05T08:59:50+08:00');
    const cfg2 = loadCockpitConfig(dir2);
    const sched3 = new CockpitScheduler({
      stateDir: dir2,
      getConfig: () => cfg2,
      hasValidSlotClaim: () => false,
      isGlobalSlotBusy: () => false,
      onTriggerSlot: () => ({ runId: 'should-not-run' }),
      now: () => clock2,
    });
    sched3.tick(clock2);
    clock2 = Date.parse('2026-06-05T09:00:45+08:00');
    expect(sched3.tick(clock2).triggered).toEqual([]);
    expect(sched3.getMissed('s1')?.missedCount).toBe(1);
  });
});

describe('cockpitRuns (T2 crash recovery & T4 approval tamper/TTL/TOCTOU)', () => {
  it('T2: crash recovery handles orphaned slot/catchup claims, 4-cell lock matrix, unknown_outcome, stalled+tainted, and in_progress idempotency', () => {
    const stateDir = mkTmp();
    const repo = path.join(stateDir, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    const script = path.join(stateDir, 's.mjs');
    fs.writeFileSync(script, `process.stdout.write('{}');`, 'utf8');
    fs.writeFileSync(
      path.join(stateDir, 'cockpit.json'),
      JSON.stringify({
        version: 1,
        playbooks: [
          { id: 'ro', name: 'RO', kind: 'script', riskLevel: 'read', command: [process.execPath, script] },
          { id: 'wr', name: 'WR', kind: 'script', riskLevel: 'write-local', lockMode: 'exclusive', lockTarget: 'cwd', cwd: repo, command: [process.execPath, script] },
        ],
      }),
      'utf8',
    );

    const cfg = loadCockpitConfig(stateDir);
    const locks1 = new CockpitLockManager({ stateDir });
    const runs1 = new CockpitRunManager({ stateDir, locks: locks1, getConfig: () => cfg, getProjects: () => [] });

    // 1) Orphaned scheduled slot claim (no run.json) -> becomes missed
    runs1.tryClaimScheduleSlot('sched-a', 'sched-a:2026-06-01T09:00', 1000, 'run_missing_slot');
    // 2) Orphaned catchup claim (no run.json) -> deleted so catchup can retry
    runs1.tryClaimCatchup('sched-a', 'sched-a:2026-06-01T09:00', 1000, 'run_missing_catchup');
    // 3) Read-only run crashed in 'claimed' -> unknown_outcome
    runs1.saveRun({
      version: 1, runId: 'run_ro_crashed', playbookId: 'ro', playbookName: 'RO',
      kind: 'script', riskLevel: 'read', lockMode: 'none',
      trigger: { source: 'desktop', actorId: 'desktop' }, params: {}, status: 'claimed', createdAt: 1000,
    });
    // 4) Direct trigger exclusive run crashed after lock promoted to 'running' -> stalled + tainted lock
    const lockKey = locks1.resolveRepoKey(repo);
    const exclLock = locks1.tryAcquireExclusiveLock({ lockKey, runId: 'run_wr_crashed', label: 'repo' });
    locks1.promoteLockToRunning(lockKey, 'run_wr_crashed', { pid: 12345, startedAt: 1000 });
    runs1.saveRun({
      version: 1, runId: 'run_wr_crashed', playbookId: 'wr', playbookName: 'WR',
      kind: 'script', riskLevel: 'write-local', lockMode: 'exclusive', canonicalLockKey: lockKey,
      trigger: { source: 'desktop', actorId: 'desktop' }, params: {}, status: 'running', pid: 12345, startedAt: 1000, createdAt: 1000,
    });
    // 5) Approval preparing-phase crash (approved_executing, no pid/startedAt) -> failed(aborted_before_spawn) + auto-released lock
    const repo2 = path.join(stateDir, 'repo2');
    fs.mkdirSync(repo2, { recursive: true });
    const lockKey2 = locks1.resolveRepoKey(repo2);
    const lockFile2 = path.join(stateDir, 'cockpit', 'locks', `${exclLock.lockKeyHash}2.json`);
    atomicCreateJsonFile(lockFile2, {
      version: 1, lockKey: lockKey2, lockKeyHash: `${exclLock.lockKeyHash}2`,
      runId: 'run_prep_crashed', phase: 'preparing', state: 'held', acquiredAt: 1000,
    });
    runs1.saveRun({
      version: 1, runId: 'run_prep_crashed', playbookId: 'wr', playbookName: 'WR',
      kind: 'script', riskLevel: 'write-local', lockMode: 'exclusive', canonicalLockKey: lockKey2,
      trigger: { source: 'mobile', actorId: 'dev1' }, params: {}, status: 'approved_executing', createdAt: 1000,
    });
    // 6) Leftover in_progress idempotency record -> unknown_outcome
    runs1.beginIdempotency({ method: 'POST', pathname: '/api/cockpit/playbooks/ro/trigger', idempotencyKey: 'key-leftover-1234', normalizedBody: {} });

    // Simulate process restart by instantiating fresh LockManager & RunManager
    const locks2 = new CockpitLockManager({ stateDir });
    const runs2 = new CockpitRunManager({ stateDir, locks: locks2, getConfig: () => cfg, getProjects: () => [] });
    const { orphanedSlots } = runs2.recoverOnStartup();

    expect(orphanedSlots).toHaveLength(1);
    expect(orphanedSlots[0].slotKey).toBe('sched-a:2026-06-01T09:00');
    // Catchup claim was cleaned up -> retry succeeds
    expect(runs2.tryClaimCatchup('sched-a', 'sched-a:2026-06-01T09:00', 1000, 'run_catchup_retry').ok).toBe(true);

    expect(runs2.getRun('run_ro_crashed')?.status).toBe('unknown_outcome');
    expect(runs2.getRun('run_wr_crashed')?.status).toBe('stalled');
    expect(locks2.checkRepoAccessForSession(repo, { agent: 'codex' }).allowed).toBe(false);
    expect(locks2.getLockByRunId('run_wr_crashed')?.state).toBe('tainted');

    // Preparing-phase crash auto-unlocked & transitioned to failed(aborted_before_spawn)
    expect(runs2.getRun('run_prep_crashed')?.status).toBe('failed');
    expect(runs2.getRun('run_prep_crashed')?.errorCode).toBe('aborted_before_spawn');
    expect(locks2.checkRepoAccessForSession(repo2, { agent: 'codex' }).allowed).toBe(true);

    // Leftover idempotency returns 409 idempotency-unknown-outcome
    expect(() =>
      runs2.beginIdempotency({ method: 'POST', pathname: '/api/cockpit/playbooks/ro/trigger', idempotencyKey: 'key-leftover-1234', normalizedBody: {} }),
    ).toThrow(/结果未知/);

    // Manual resolve releases tainted lock
    runs2.resolveRun({ runId: 'run_wr_crashed', actorId: 'desktop', note: 'verified dead', releaseTaintedLock: true });
    expect(locks2.checkRepoAccessForSession(repo, { agent: 'codex' }).allowed).toBe(true);
  });

  it('T4: rejects tampered artifact, expired TTL, and hot-reloaded action playbook; consumes immutable snapshot on valid approve', async () => {
    const stateDir = mkTmp();
    const repo = path.join(stateDir, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    const genScript = path.join(stateDir, 'gen.mjs');
    const actionScript = path.join(stateDir, 'action.mjs');
    const actionOut = path.join(stateDir, 'action-consumed.txt');

    fs.writeFileSync(
      genScript,
      `
import fs from 'node:fs';
import path from 'node:path';
const artDir = process.env.SHOAL_ARTIFACTS_DIR;
fs.writeFileSync(path.join(artDir, 'draft.md'), 'ORIGINAL-CONTENT', 'utf8');
process.stdout.write(JSON.stringify({
  summary: 'draft ready',
  approvalRequest: {
    title: 'Push Draft',
    summary: 'Review before push',
    ttlSec: 120,
    artifacts: [{ id: 'd1', label: 'draft.md', relPath: 'draft.md' }],
    actionPlaybookId: 'push-action',
    actionParams: { target: 'blog' }
  }
}));
`,
      'utf8',
    );
    fs.writeFileSync(
      actionScript,
      `
import fs from 'node:fs';
import path from 'node:path';
const snapDir = process.env.SHOAL_APPROVED_ARTIFACTS_DIR;
// Slight delay to prove tampering original artifacts/ after 202 cannot affect frozen snapshot
setTimeout(() => {
  const txt = fs.readFileSync(path.join(snapDir, 'draft.md'), 'utf8');
  fs.writeFileSync(${JSON.stringify(actionOut)}, txt, 'utf8');
  process.stdout.write(JSON.stringify({ summary: 'pushed ' + txt }));
}, 120);
`,
      'utf8',
    );

    const writeConfig = (extraActionFlag = 'v1', allowMobileApprove = true) => {
      fs.writeFileSync(
        path.join(stateDir, 'cockpit.json'),
        JSON.stringify({
          version: 1,
          playbooks: [
            { id: 'gen', name: 'Gen', kind: 'script', riskLevel: 'read', command: [process.execPath, genScript] },
            {
              id: 'push-action',
              name: 'Push Action',
              kind: 'script',
              riskLevel: 'external',
              approvalOnly: true,
              allowMobileApprove,
              lockMode: 'exclusive',
              lockTarget: 'cwd',
              cwd: repo,
              command: [process.execPath, actionScript, extraActionFlag],
              paramsSchema: [{ name: 'target', label: 'Target', type: 'string', enum: ['blog'], required: true }],
            },
          ],
        }),
        'utf8',
      );
    };

    writeConfig('v1', true);
    let clock = 1_700_000_000_000;
    let cfg = loadCockpitConfig(stateDir);
    const locks = new CockpitLockManager({ stateDir });
    const runs = new CockpitRunManager({
      stateDir,
      locks,
      getConfig: () => cfg,
      getProjects: () => [],
      now: () => clock,
    });

    const waitStatus = async (runId: string, want: string) => {
      for (let i = 0; i < 100; i++) {
        if (runs.getRun(runId)?.status === want) return runs.getRun(runId)!;
        await new Promise(r => setTimeout(r, 30));
      }
      throw new Error(`timeout waiting ${runId} -> ${want}, got ${runs.getRun(runId)?.status} (${runs.getRun(runId)?.error})`);
    };

    // Case A: Tampered artifact rejected -> 409 artifact-tampered + lock released
    const runA = runs.startScriptRun({
      playbook: cfg.playbooksById.get('gen')!,
      params: {},
      trigger: { source: 'desktop', actorId: 'desktop' },
    });
    const awaitingA = await waitStatus(runA.runId, 'awaiting_approval');
    const aprA = awaitingA.approval!;
    // Tamper 1 byte in artifacts/draft.md
    fs.writeFileSync(path.join(runs.artifactsDir(runA.runId), 'draft.md'), 'TAMPERED-CONTENT', 'utf8');
    expect(() =>
      runs.decideApproval({
        approvalId: aprA.approvalId,
        decision: 'approve',
        runId: runA.runId,
        version: aprA.version,
        contentSha256: aprA.contentSha256,
        nonce: aprA.nonce!,
        actorId: 'dev1',
        source: 'mobile',
      }),
    ).toThrow(/产物内容已变化/);
    expect(runs.getRun(runA.runId)?.status).toBe('invalidated');
    expect(locks.listLocks()).toHaveLength(0);

    // Case B: Expired TTL rejected -> 409 approval-expired
    const runB = runs.startScriptRun({
      playbook: cfg.playbooksById.get('gen')!,
      params: {},
      trigger: { source: 'desktop', actorId: 'desktop' },
    });
    const awaitingB = await waitStatus(runB.runId, 'awaiting_approval');
    const aprB = awaitingB.approval!;
    clock += 121_000;
    expect(() =>
      runs.decideApproval({
        approvalId: aprB.approvalId,
        decision: 'approve',
        runId: runB.runId,
        version: aprB.version,
        contentSha256: aprB.contentSha256,
        nonce: aprB.nonce!,
        actorId: 'dev1',
        source: 'mobile',
      }),
    ).toThrow(/有效期/);
    expect(runs.getRun(runB.runId)?.status).toBe('expired');

    // Case C: Hot-reloading action playbook command invalidates pending approval
    const runC = runs.startScriptRun({
      playbook: cfg.playbooksById.get('gen')!,
      params: {},
      trigger: { source: 'desktop', actorId: 'desktop' },
    });
    const awaitingC = await waitStatus(runC.runId, 'awaiting_approval');
    const aprC = awaitingC.approval!;
    writeConfig('v2-swapped', true);
    cfg = loadCockpitConfig(stateDir);
    expect(() =>
      runs.decideApproval({
        approvalId: aprC.approvalId,
        decision: 'approve',
        runId: runC.runId,
        version: aprC.version,
        contentSha256: aprC.contentSha256,
        nonce: aprC.nonce!,
        actorId: 'desktop',
        source: 'desktop',
      }),
    ).toThrow(/定义已变更/);
    expect(runs.getRun(runC.runId)?.status).toBe('invalidated');

    // Case D: Valid approval freezes snapshot (post-approve tamper of artifacts/ does NOT affect executed bytes)
    writeConfig('v1', true);
    cfg = loadCockpitConfig(stateDir);
    const runD = runs.startScriptRun({
      playbook: cfg.playbooksById.get('gen')!,
      params: {},
      trigger: { source: 'desktop', actorId: 'desktop' },
    });
    const awaitingD = await waitStatus(runD.runId, 'awaiting_approval');
    const aprD = awaitingD.approval!;
    const decided = runs.decideApproval({
      approvalId: aprD.approvalId,
      decision: 'approve',
      runId: runD.runId,
      version: aprD.version,
      contentSha256: aprD.contentSha256,
      nonce: aprD.nonce!,
      actorId: 'dev1',
      source: 'mobile',
    });
    expect(decided.statusCode).toBe(202);
    // Immediately tamper original artifacts/ while async action script is still sleeping
    fs.writeFileSync(path.join(runs.artifactsDir(runD.runId), 'draft.md'), 'POST-APPROVE-TAMPER', 'utf8');
    await waitStatus(runD.runId, 'succeeded');
    expect(fs.readFileSync(actionOut, 'utf8')).toBe('ORIGINAL-CONTENT');
    expect(locks.listLocks()).toHaveLength(0);
  });
});
