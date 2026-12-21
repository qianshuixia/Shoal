import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { projectCockpitSnapshotForMobile } from './cockpit.ts';
import { loadCockpitConfig, type CockpitServiceConfig } from './cockpitConfig.ts';
import { CockpitServiceManager } from './cockpitServices.ts';

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-cockpit-svc-'));
  tmpDirs.push(dir);
  return dir;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      if (!addr || typeof addr === 'string') {
        s.close();
        reject(new Error('no port'));
        return;
      }
      const p = addr.port;
      s.close(() => resolve(p));
    });
  });
}

async function isHealthUp(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(800) });
    return res.ok;
  } catch {
    return false;
  }
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('cockpitConfig services validation', () => {
  it('parses valid loopback companion service and rejects non-loopback healthUrl or empty command', () => {
    const dir = makeTmpDir();
    fs.writeFileSync(
      path.join(dir, 'cockpit.json'),
      JSON.stringify({
        version: 1,
        services: [
          {
            id: 'site-data-hub',
            name: '数据中台',
            command: [process.execPath, '-v'],
            cwd: dir,
            healthUrl: 'http://127.0.0.1:47820/api/health',
            startupTimeoutMs: 10000,
            restartOnExit: true,
            enabled: true,
          },
          {
            id: 'bad-ssrf',
            name: 'External',
            command: [process.execPath, '-v'],
            healthUrl: 'http://example.com/health',
          },
          {
            id: 'bad-cmd',
            command: [],
          },
        ],
      }),
      'utf8',
    );
    const cfg = loadCockpitConfig(dir);
    expect(cfg.configError).toBeUndefined();
    expect(cfg.services).toHaveLength(1);
    expect(cfg.services[0].id).toBe('site-data-hub');
    expect(cfg.services[0].healthUrl).toBe('http://127.0.0.1:47820/api/health');
    expect(cfg.warnings.some(w => w.includes('bad-ssrf'))).toBe(true);
    expect(cfg.warnings.some(w => w.includes('bad-cmd'))).toBe(true);
  });

  it('auto-discovers local loopback plugins from <stateDir>/plugins/*/manifest.json and rejects non-loopback URLs', () => {
    const dir = makeTmpDir();
    const okDir = path.join(dir, 'plugins', 'my-hub');
    const badDir = path.join(dir, 'plugins', 'evil-remote');
    fs.mkdirSync(okDir, { recursive: true });
    fs.mkdirSync(badDir, { recursive: true });

    fs.writeFileSync(
      path.join(okDir, 'manifest.json'),
      JSON.stringify({
        version: 1,
        id: 'my-hub',
        name: '本地看板',
        icon: 'chart',
        order: 1,
        url: 'http://127.0.0.1:47820/',
        startMode: 'on-demand',
        service: {
          command: [process.execPath, '-v'],
          healthUrl: 'http://127.0.0.1:47820/api/health',
        },
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(badDir, 'manifest.json'),
      JSON.stringify({
        version: 1,
        id: 'evil-remote',
        name: 'Remote',
        url: 'https://evil.example.com/',
      }),
      'utf8',
    );

    const cfg = loadCockpitConfig(dir);
    expect(cfg.hasCockpitConfig).toBe(false); // pure plugins/ dir must NOT falsely trigger cockpit fail-closed
    expect(cfg.plugins).toHaveLength(1);
    expect(cfg.plugins[0]).toMatchObject({
      id: 'my-hub',
      name: '本地看板',
      origin: 'http://127.0.0.1:47820',
      serviceId: 'my-hub',
      startMode: 'on-demand',
    });
    expect(cfg.services).toHaveLength(1);
    expect(cfg.services[0].cwd).toBe(okDir);
    expect(cfg.services[0].startMode).toBe('on-demand');
    expect(cfg.warnings.some(w => w.includes('evil-remote'))).toBe(true);

    // Mobile snapshot projection must NEVER leak desktop local plugins
    const mobileSnap = projectCockpitSnapshotForMobile({
      configured: true,
      assistantName: '管家',
      configWarnings: [],
      timezone: 'Asia/Shanghai',
      hasProjectGroups: false,
      groups: [],
      projectLinks: {},
      connectors: [],
      cards: [],
      playbooks: [],
      schedules: [],
      runs: [],
      pendingApprovals: [],
      locks: [],
      plugins: [
        {
          id: 'my-hub',
          name: '本地看板',
          order: 1,
          url: 'http://127.0.0.1:47820/',
          startMode: 'eager',
          hasService: true,
          serviceState: 'running',
        },
      ],
      quotaPools: [],
      briefing: {
        date: '2026-12-20',
        mode: 'deterministic',
        generatedAt: 0,
        greeting: '',
        headline: '',
        paragraphs: [],
        priorities: [],
        suggestions: [],
        factPackBytes: 0,
      },
      briefingGenerating: false,
      briefingAiEnabled: false,
      briefingProvider: 'codex',
      todos: [],
      lanes: [],
      personalActions: [],
      personalDoneToday: [],
      projectSignals: {},
      ideaCaptureEnabled: true,
      updatedAt: 0,
    });
    expect(mobileSnap.plugins).toBeUndefined();
  });
});

describe('CockpitServiceManager', () => {
  it('spawns a real loopback HTTP companion service on start and terminates its process tree cleanly on shutdown', async () => {
    const dir = makeTmpDir();
    const port = await getFreePort();
    const scriptPath = path.join(dir, 'mini-srv.mjs');
    fs.writeFileSync(
      scriptPath,
      [
        "import http from 'node:http';",
        `const s = http.createServer((req, res) => { res.writeHead(200); res.end('ok'); });`,
        `s.listen(${port}, '127.0.0.1', () => console.log('READY'));`,
      ].join('\n'),
      'utf8',
    );

    const healthUrl = `http://127.0.0.1:${port}/health`;
    const cfg: CockpitServiceConfig = {
      id: 'mini-srv',
      name: 'Mini Server',
      command: [process.execPath, scriptPath],
      cwd: dir,
      healthUrl,
      startupTimeoutMs: 10_000,
      restartOnExit: true,
      startMode: 'eager',
      enabled: true,
      configHash: 'hash-1',
    };

    const mgr = new CockpitServiceManager({ stateDir: dir, log: () => {} });
    mgr.syncConfigs([cfg]);
    const st = await mgr.waitUntilReady('mini-srv', 10_000);
    expect(st?.state).toBe('running');
    expect(st?.managed).toBe(true);
    expect(st?.pid).toBeGreaterThan(0);
    expect(await isHealthUp(healthUrl)).toBe(true);

    // Log file should be created under stateDir/cockpit/logs
    expect(fs.existsSync(path.join(dir, 'cockpit', 'logs', 'service-mini-srv.log'))).toBe(true);

    // Shutdown MUST cleanly terminate the managed child
    await mgr.shutdown();
    expect(await isHealthUp(healthUrl)).toBe(false);
    expect(mgr.listStatuses()[0].state).toBe('stopped');
  }, 15_000);

  it('detects already-running external service via healthUrl and never kills it on shutdown', async () => {
    const dir = makeTmpDir();
    const port = await getFreePort();
    const extServer = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end('external-ok');
    });
    await new Promise<void>(resolve => extServer.listen(port, '127.0.0.1', resolve));

    try {
      const healthUrl = `http://127.0.0.1:${port}/api/health`;
      const mgr = new CockpitServiceManager({ stateDir: dir, log: () => {} });
      mgr.syncConfigs([
        {
          id: 'ext-svc',
          name: 'External',
          command: [process.execPath, '-e', 'setTimeout(()=>{}, 60000)'],
          healthUrl,
          startupTimeoutMs: 5000,
          restartOnExit: true,
          startMode: 'eager',
          enabled: true,
          configHash: 'hash-ext',
        },
      ]);
      const st = await mgr.waitUntilReady('ext-svc', 5000);
      expect(st?.state).toBe('external');
      expect(st?.managed).toBe(false);
      expect(st?.pid).toBeUndefined();

      await mgr.shutdown();
      // External server MUST still be alive!
      expect(await isHealthUp(healthUrl)).toBe(true);
    } finally {
      await new Promise<void>(resolve => extServer.close(() => resolve()));
    }
  });

  it('stops a managed service when disabled via hot reload syncConfigs', async () => {
    const dir = makeTmpDir();
    const port = await getFreePort();
    const scriptPath = path.join(dir, 'reload-srv.mjs');
    fs.writeFileSync(
      scriptPath,
      [
        "import http from 'node:http';",
        `http.createServer((_req, res) => { res.writeHead(200); res.end('ok'); }).listen(${port}, '127.0.0.1');`,
      ].join('\n'),
      'utf8',
    );
    const healthUrl = `http://127.0.0.1:${port}/health`;
    const baseCfg: CockpitServiceConfig = {
      id: 'reload-srv',
      name: 'Reload Server',
      command: [process.execPath, scriptPath],
      cwd: dir,
      healthUrl,
      startupTimeoutMs: 10_000,
      restartOnExit: true,
      startMode: 'eager',
      enabled: true,
      configHash: 'hash-r1',
    };

    const mgr = new CockpitServiceManager({ stateDir: dir, log: () => {} });
    try {
      mgr.syncConfigs([baseCfg]);
      const st = await mgr.waitUntilReady('reload-srv', 10_000);
      expect(st?.state).toBe('running');

      // Disable on reload -> must stop child (poll up to 5s to avoid Windows taskkill jitter under heavy parallel load)
      mgr.syncConfigs([{ ...baseCfg, enabled: false }]);
      const deadline = Date.now() + 5000;
      let stillUp = true;
      while (Date.now() < deadline) {
        stillUp = await isHealthUp(healthUrl);
        if (!stillUp) break;
        await new Promise(r => setTimeout(r, 100));
      }
      expect(stillUp).toBe(false);
    } finally {
      await mgr.shutdown();
    }
  }, 15_000);
});
