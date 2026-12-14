import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from './http.ts';
import { SessionManager } from './sessions.ts';
import { createMemoryStore } from './store.ts';
import { createUsage } from './usage.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!();
  }
});

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as AddressInfo).port;
      s.close(err => (err ? reject(err) : resolve(p)));
    });
    s.on('error', reject);
  });
}

async function bootTestWorkbench(opts?: { writeCockpitConfig?: (stateDir: string, repoDir: string) => void }) {
  const prevFake = process.env.WORKBENCH_FAKE_AGENT;
  process.env.WORKBENCH_FAKE_AGENT = '1';
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-cockpit-int-'));
  const repoDir = path.join(stateDir, 'demo-repo');
  fs.mkdirSync(repoDir, { recursive: true });

  opts?.writeCockpitConfig?.(stateDir, repoDir);

  const store = createMemoryStore();
  const project = { id: 'proj-1', name: 'Demo Repo', path: repoDir, createdAt: Date.now() };
  store.addProject(project);
  const mainPort = await getFreePort();
  const sessions = new SessionManager({ port: mainPort, token: 'tok', stateDir });
  const usage = createUsage({ stateDir, source: store });
  const app = createApp({ port: mainPort, mobilePort: 0, token: 'tok', store, sessions, stateDir, usage });

  await new Promise<void>(resolve => app.server.listen(mainPort, '127.0.0.1', resolve));
  const mainOrigin = `http://127.0.0.1:${mainPort}`;

  // Enable mobile gateway on ephemeral port
  const cfgRes = await fetch(`${mainOrigin}/api/mobile/admin/config`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: mainOrigin },
    body: JSON.stringify({ enabled: true, lanEnabled: false, keepAwake: false }),
  });
  expect(cfgRes.status).toBe(200);
  const admin = (await cfgRes.json()) as { actualPort: number };
  const mobOrigin = `http://127.0.0.1:${admin.actualPort}`;

  cleanups.push(async () => {
    await app.cockpit.shutdown();
    await app.mobile.close();
    await sessions.killAll();
    await new Promise<void>(resolve => app.server.close(() => resolve()));
    fs.rmSync(stateDir, { recursive: true, force: true });
    if (prevFake === undefined) delete process.env.WORKBENCH_FAKE_AGENT;
    else process.env.WORKBENCH_FAKE_AGENT = prevFake;
  });

  const pairDevice = async (deviceName: string, scope?: 'cockpit' | 'full') => {
    const startRes = await fetch(`${mainOrigin}/api/mobile/admin/pair/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: mainOrigin },
      body: '{}',
    });
    const started = (await startRes.json()) as { activePair: { pairUrl: string } };
    const pairToken = started.activePair.pairUrl.split('#pair=')[1];
    const claimRes = await fetch(`${mobOrigin}/api/mobile/pair/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-shoal-mobile': '1', origin: mobOrigin },
      body: JSON.stringify({ pairToken, deviceName }),
    });
    const claimed = (await claimRes.json()) as { claimId: string; claimSecret: string; code: string };
    const approveRes = await fetch(`${mainOrigin}/api/mobile/admin/pair/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: mainOrigin },
      body: JSON.stringify({ code: claimed.code, ...(scope ? { scope } : {}) }),
    });
    expect(approveRes.status).toBe(200);
    const redeemRes = await fetch(`${mobOrigin}/api/mobile/pair/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-shoal-mobile': '1', origin: mobOrigin },
      body: JSON.stringify({ claimId: claimed.claimId, claimSecret: claimed.claimSecret }),
    });
    expect(redeemRes.status).toBe(200);
    const cookie = (redeemRes.headers.get('set-cookie') ?? '').split(';')[0];
    const redeemed = (await redeemRes.json()) as { device: { id: string } };
    return { cookie, deviceId: redeemed.device.id };
  };

  return { stateDir, repoDir, project, app, mainOrigin, mobOrigin, pairDevice };
}

describe('cockpit end-to-end security & release gates (T3, T5, T6)', () => {
  it('T3 + T5: enforces two-device Idempotency-Key + catchup dedup, mobile cockpit HTTP/WS isolation, positive whitelist redaction, fail-closed broken config, and instant 401 revoke', async () => {
    const countFile = path.join(os.tmpdir(), `shoal-count-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);
    cleanups.push(() => { try { fs.unlinkSync(countFile); } catch { /* ignore */ } });

    const { stateDir, mainOrigin, mobOrigin, pairDevice, app } = await bootTestWorkbench({
      writeCockpitConfig: (sDir, rDir) => {
        const script = path.join(sDir, 'brief.mjs');
        const actionScript = path.join(sDir, 'action.mjs');
        fs.writeFileSync(
          script,
          `
import fs from 'node:fs';
import path from 'node:path';
const cf = ${JSON.stringify(countFile)};
const prev = fs.existsSync(cf) ? Number(fs.readFileSync(cf, 'utf8')) : 0;
fs.writeFileSync(cf, String(prev + 1), 'utf8');
const artDir = process.env.SHOAL_ARTIFACTS_DIR;
fs.writeFileSync(path.join(artDir, 'proposal.md'), 'SAFE-DRAFT-BODY', 'utf8');
process.stdout.write(JSON.stringify({
  summary: 'Brief generated from ' + ${JSON.stringify(rDir)},
  cards: [{ id: 'daily-1', title: '今日增长开局清单', summary: 'Ready for review' }],
  approvalRequest: {
    title: '审批推送草稿',
    summary: '核对内容后执行确定性推草稿箱',
    ttlSec: 300,
    artifacts: [{ id: 'a1', label: 'proposal.md', relPath: 'proposal.md' }],
    actionPlaybookId: 'push-draft',
    actionParams: { projectId: 'proj-1' }
  }
}));
`,
          'utf8',
        );
        fs.writeFileSync(
          actionScript,
          `process.stdout.write(JSON.stringify({ summary: 'pushed cleanly' }));`,
          'utf8',
        );
        fs.writeFileSync(
          path.join(sDir, 'cockpit.json'),
          JSON.stringify({
            version: 1,
            timezone: 'Asia/Shanghai',
            playbooks: [
              {
                id: 'daily-brief',
                name: '每日增长开局清单',
                kind: 'script',
                riskLevel: 'read',
                command: [process.execPath, script],
                cwd: rDir,
                allowMobile: true,
                paramsSchema: [],
              },
              {
                id: 'desktop-only-pb',
                name: 'Desktop Secret Playbook',
                kind: 'script',
                riskLevel: 'read',
                command: [process.execPath, script],
                cwd: rDir,
                allowMobile: false,
                paramsSchema: [],
              },
              {
                id: 'push-draft',
                name: '确定性推草稿',
                kind: 'script',
                riskLevel: 'external',
                approvalOnly: true,
                allowMobile: false,
                allowMobileApprove: true,
                lockMode: 'exclusive',
                lockTarget: 'param:projectId',
                command: [process.execPath, actionScript],
                cwd: rDir,
                paramsSchema: [{ name: 'projectId', label: 'Project', type: 'projectId', required: true }],
              },
            ],
            schedules: [
              { id: 'morning', name: 'Morning', cron: '0 9 * * *', playbookId: 'daily-brief', misfirePolicy: 'skip' },
            ],
          }),
          'utf8',
        );
      },
    });

    // Desktop mutating /api/cockpit/* MUST reject missing Origin with 403
    const noOriginRes = await fetch(`${mainOrigin}/api/cockpit/reload`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(noOriginRes.status).toBe(403);

    // Pair TWO separate mobile devices -> both default to 'cockpit' scope because cockpit.json exists
    const devA = await pairDevice('Phone A');
    const devB = await pairDevice('Phone B');

    const sessA = (await (await fetch(`${mobOrigin}/api/mobile/session`, { headers: { cookie: devA.cookie } })).json()) as {
      authenticated: boolean;
      effectiveMode: string;
    };
    expect(sessA.authenticated).toBe(true);
    expect(sessA.effectiveMode).toBe('cockpit');

    // T5 (HTTP): cockpit phone calling legacy free task creation / feedback / attachments -> 403 cockpit-restricted
    for (const [method, url, body] of [
      ['POST', '/api/tasks', { projectId: 'proj-1', agent: 'fake', prompt: 'free prompt' }],
      ['POST', '/api/tasks/nonexistent/feedback', { text: 'hi', mode: 'same' }],
      ['POST', '/api/tasks/nonexistent/switch', { agent: 'fake' }],
      ['POST', '/api/cards/c1/forward', { to: { projectId: 'proj-1', agent: 'fake' } }],
    ] as const) {
      const r = await fetch(`${mobOrigin}${url}`, {
        method,
        headers: { 'content-type': 'application/json', 'x-shoal-mobile': '1', origin: mobOrigin, cookie: devA.cookie },
        body: JSON.stringify(body),
      });
      expect(r.status).toBe(403);
      const j = (await r.json()) as { code?: string };
      expect(j.code).toBe('cockpit-restricted');
    }

    // T5 (WS): cockpit phone sending term-key / in / watch-term gets { t: 'error', code: 'cockpit-restricted' }
    const ws = new WebSocket(`ws://127.0.0.1:${new URL(mobOrigin).port}/ws`, {
      headers: { origin: mobOrigin, cookie: devA.cookie },
    });
    const wsMsgs: Array<{ t: string; code?: string; state?: unknown }> = [];
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    ws.on('message', raw => {
      try { wsMsgs.push(JSON.parse(raw.toString())); } catch { /* ignore */ }
    });
    ws.send(JSON.stringify({ t: 'term-key', id: 's1', d: 'y' }));
    ws.send(JSON.stringify({ t: 'watch-term', id: 's1' }));
    await new Promise(r => setTimeout(r, 120));
    expect(wsMsgs.filter(m => m.t === 'error' && m.code === 'cockpit-restricted').length).toBeGreaterThanOrEqual(2);

    // T5 (Redaction): GET /api/state & GET /api/cockpit/state MUST NOT leak stateDir, command, or desktop-only playbooks
    const stateText = await (await fetch(`${mobOrigin}/api/state`, { headers: { cookie: devA.cookie } })).text();
    expect(stateText).not.toContain(stateDir);
    expect(stateText).not.toContain('desktop-only-pb');
    expect(stateText).not.toContain('action.mjs');

    // T3 (Two-device shared Idempotency-Key): devA & devB trigger concurrently with same Idempotency-Key -> script executes ONCE!
    const sharedKey = 'shared-idem-key-0001';
    const [rA, rB] = await Promise.all([
      fetch(`${mobOrigin}/api/cockpit/playbooks/daily-brief/trigger`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-shoal-mobile': '1',
          origin: mobOrigin,
          cookie: devA.cookie,
          'idempotency-key': sharedKey,
        },
        body: JSON.stringify({ params: {} }),
      }),
      fetch(`${mobOrigin}/api/cockpit/playbooks/daily-brief/trigger`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-shoal-mobile': '1',
          origin: mobOrigin,
          cookie: devB.cookie,
          'idempotency-key': sharedKey,
        },
        body: JSON.stringify({ params: {} }),
      }),
    ]);
    const bA = (await rA.json()) as { run?: { runId: string }; code?: string };
    const bB = (await rB.json()) as { run?: { runId: string }; code?: string };
    expect([rA.status, rB.status].some(s => s === 202)).toBe(true);
    const runId = bA.run?.runId ?? bB.run?.runId;
    expect(runId).toBeTruthy();

    // Wait for script to reach awaiting_approval
    let approval: { approvalId: string; runId: string; version: number; contentSha256: string; nonce: string } | undefined;
    for (let i = 0; i < 100; i++) {
      const snap = (await (await fetch(`${mobOrigin}/api/cockpit/state`, { headers: { cookie: devA.cookie } })).json()) as {
        pendingApprovals: Array<{ approvalId: string; runId: string; version: number; contentSha256: string; nonce?: string }>;
      };
      const found = snap.pendingApprovals.find(a => a.runId === runId);
      if (found && found.nonce) {
        approval = found as typeof approval;
        break;
      }
      await new Promise(r => setTimeout(r, 40));
    }
    expect(approval).toBeDefined();
    expect(Number(fs.readFileSync(countFile, 'utf8'))).toBe(1);

    // Same Idempotency-Key with DIFFERENT payload -> 409 idempotency-payload-mismatch
    const mismatchRes = await fetch(`${mobOrigin}/api/cockpit/playbooks/daily-brief/trigger`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-shoal-mobile': '1',
        origin: mobOrigin,
        cookie: devA.cookie,
        'idempotency-key': sharedKey,
      },
      body: JSON.stringify({ params: {}, confirmed: true }),
    });
    expect(mismatchRes.status).toBe(409);
    expect(((await mismatchRes.json()) as { code: string }).code).toBe('idempotency-payload-mismatch');

    // T3 (Two devices with DIFFERENT keys racing to approve same approval card) -> exactly ONE 202, ONE 409 approval-stale!
    const approvePayload = {
      decision: 'approve',
      runId: approval!.runId,
      version: approval!.version,
      contentSha256: approval!.contentSha256,
      nonce: approval!.nonce,
    };
    const [apA, apB] = await Promise.all([
      fetch(`${mobOrigin}/api/cockpit/approvals/${approval!.approvalId}/decision`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-shoal-mobile': '1',
          origin: mobOrigin,
          cookie: devA.cookie,
          'idempotency-key': 'approve-dev-a-1111',
        },
        body: JSON.stringify(approvePayload),
      }),
      fetch(`${mobOrigin}/api/cockpit/approvals/${approval!.approvalId}/decision`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-shoal-mobile': '1',
          origin: mobOrigin,
          cookie: devB.cookie,
          'idempotency-key': 'approve-dev-b-2222',
        },
        body: JSON.stringify(approvePayload),
      }),
    ]);
    const statuses = [apA.status, apB.status].sort();
    expect(statuses).toEqual([202, 409]);
    // Verify 202 response text is positive-whitelist redacted (no approvedActionSnapshot / command / action.mjs)
    const okRespText = apA.status === 202 ? await apA.text() : await apB.text();
    expect(okRespText).not.toContain('approvedActionSnapshot');
    expect(okRespText).not.toContain('action.mjs');
    expect(okRespText).not.toContain(stateDir);

    // T5 (Fail-closed on corrupted cockpit.json): break JSON syntax + reload -> mobile MUST remain 'cockpit' (NOT fail-open to 'full')
    fs.writeFileSync(path.join(stateDir, 'cockpit.json'), '{ broken json', 'utf8');
    const reloadRes = await fetch(`${mainOrigin}/api/cockpit/reload`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: mainOrigin },
      body: '{}',
    });
    expect(reloadRes.status).toBe(200);
    expect(app.cockpit.hasCockpitConfig()).toBe(true);
    const blockedAfterCorrupt = await fetch(`${mobOrigin}/api/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-shoal-mobile': '1', origin: mobOrigin, cookie: devA.cookie },
      body: JSON.stringify({ projectId: 'proj-1', agent: 'fake', prompt: 'try bypass' }),
    });
    expect(blockedAfterCorrupt.status).toBe(403);

    // T5 (Instant revoke-all -> WS receives 'revoked' & subsequent HTTP immediately 401)
    const revRes = await fetch(`${mainOrigin}/api/mobile/admin/devices/revoke-all`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: mainOrigin },
      body: '{}',
    });
    expect(revRes.status).toBe(200);
    await new Promise(r => setTimeout(r, 120));
    expect(wsMsgs.some(m => m.t === 'revoked')).toBe(true);
    const afterRevokeA = await fetch(`${mobOrigin}/api/cockpit/state`, { headers: { cookie: devA.cookie } });
    const afterRevokeB = await fetch(`${mobOrigin}/api/state`, { headers: { cookie: devB.cookie } });
    expect(afterRevokeA.status).toBe(401);
    expect(afterRevokeB.status).toBe(401);
  });

  it('T6: clean environment without cockpit.json boots with zero errors, flat projects, and full legacy mobile compatibility', async () => {
    const { mainOrigin, mobOrigin, pairDevice } = await bootTestWorkbench();
    const state = (await (await fetch(`${mainOrigin}/api/state`)).json()) as {
      cockpit?: { configured: boolean; hasProjectGroups: boolean; configError?: string };
    };
    expect(state.cockpit?.configured).toBe(false);
    expect(state.cockpit?.hasProjectGroups).toBe(false);
    expect(state.cockpit?.configError).toBeUndefined();

    const dev = await pairDevice('Clean Phone');
    const sess = (await (await fetch(`${mobOrigin}/api/mobile/session`, { headers: { cookie: dev.cookie } })).json()) as {
      effectiveMode: string;
    };
    expect(sess.effectiveMode).toBe('full');
  });

  it('T3 catchup dedup + allowMobileApprove hot-reload downgrade blocks mobile approval', async () => {
    const { stateDir, mainOrigin, mobOrigin, pairDevice, app } = await bootTestWorkbench({
      writeCockpitConfig: (sDir, rDir) => {
        const script = path.join(sDir, 'scan.mjs');
        const actScript = path.join(sDir, 'act.mjs');
        fs.writeFileSync(
          script,
          `
import fs from 'node:fs';
import path from 'node:path';
fs.writeFileSync(path.join(process.env.SHOAL_ARTIFACTS_DIR, 'a.txt'), 'BODY', 'utf8');
process.stdout.write(JSON.stringify({
  summary: 'ok',
  approvalRequest: {
    title: 'External Push',
    summary: 'Confirm push',
    artifacts: [{ id: 'a', label: 'a.txt', relPath: 'a.txt' }],
    actionPlaybookId: 'act',
    actionParams: {}
  }
}));
`,
          'utf8',
        );
        fs.writeFileSync(actScript, `process.stdout.write(JSON.stringify({ summary: 'done' }));`, 'utf8');
        fs.writeFileSync(
          path.join(sDir, 'cockpit.json'),
          JSON.stringify({
            version: 1,
            timezone: 'Asia/Shanghai',
            playbooks: [
              { id: 'scan', name: 'Scan', kind: 'script', riskLevel: 'read', command: [process.execPath, script], allowMobile: true },
              {
                id: 'act', name: 'Act', kind: 'script', riskLevel: 'external', approvalOnly: true,
                allowMobileApprove: true, lockMode: 'exclusive', lockTarget: 'cwd', cwd: rDir,
                command: [process.execPath, actScript],
              },
            ],
            schedules: [{ id: 'due-check', name: 'Due Check', cron: '15 9 * * *', playbookId: 'scan' }],
          }),
          'utf8',
        );
      },
    });

    const devA = await pairDevice('Phone A');
    const devB = await pairDevice('Phone B');

    // Create missed schedule slots by jumping scheduler clock +48h forward (Asia/Shanghai has no DST -> always crosses 2 daily 09:15 slots)
    app.cockpit.scheduler.tick(Date.now() + 48 * 3_600_000);
    const missed = app.cockpit.scheduler.getMissed('due-check');
    expect(missed?.missedCount).toBe(2);

    // Two devices racing to catch up the same missed slot with DIFFERENT Idempotency-Keys -> exactly ONE 202, ONE 409!
    const [cA, cB] = await Promise.all([
      fetch(`${mobOrigin}/api/cockpit/schedules/due-check/catchup`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json', 'x-shoal-mobile': '1', origin: mobOrigin,
          cookie: devA.cookie, 'idempotency-key': 'catchup-dev-a-1111',
        },
        body: JSON.stringify({ missedSlotKey: missed!.latestSlotKey }),
      }),
      fetch(`${mobOrigin}/api/cockpit/schedules/due-check/catchup`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json', 'x-shoal-mobile': '1', origin: mobOrigin,
          cookie: devB.cookie, 'idempotency-key': 'catchup-dev-b-2222',
        },
        body: JSON.stringify({ missedSlotKey: missed!.latestSlotKey }),
      }),
    ]);
    expect([cA.status, cB.status].sort()).toEqual([202, 409]);

    // Wait for pending approval, then hot-reload allowMobileApprove -> false and verify mobile is blocked with 403!
    let apr: { approvalId: string; runId: string; version: number; contentSha256: string; nonce: string } | undefined;
    for (let i = 0; i < 80; i++) {
      const st = app.cockpit.snapshot();
      const hit = st.pendingApprovals[0];
      if (hit?.nonce) {
        apr = hit as typeof apr;
        break;
      }
      await new Promise(r => setTimeout(r, 40));
    }
    expect(apr).toBeDefined();

    const curCfg = JSON.parse(fs.readFileSync(path.join(stateDir, 'cockpit.json'), 'utf8'));
    curCfg.playbooks[1].allowMobileApprove = false;
    fs.writeFileSync(path.join(stateDir, 'cockpit.json'), JSON.stringify(curCfg), 'utf8');
    await fetch(`${mainOrigin}/api/cockpit/reload`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: mainOrigin },
      body: '{}',
    });

    const deniedMob = await fetch(`${mobOrigin}/api/cockpit/approvals/${apr!.approvalId}/decision`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json', 'x-shoal-mobile': '1', origin: mobOrigin,
        cookie: devA.cookie, 'idempotency-key': 'mob-try-after-downgrade-1',
      },
      body: JSON.stringify({
        decision: 'approve',
        runId: apr!.runId,
        version: apr!.version,
        contentSha256: apr!.contentSha256,
        nonce: apr!.nonce,
      }),
    });
    expect(deniedMob.status).toBe(403);
    expect(((await deniedMob.json()) as { code: string }).code).toBe('approval-desktop-only');
  });
});
