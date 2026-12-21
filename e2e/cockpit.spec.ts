import { test, expect } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

const OUT = path.resolve('.tmp/cockpit-phase1-e2e');
fs.mkdirSync(OUT, { recursive: true });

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

async function waitReady(url: string, timeoutMs = 15_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch { /* retry */ }
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

test('Cockpit Phase 1 dual-viewport E2E: track grouping, connector v0 + degraded isolation, daily growth & review flows, approval card, and mobile 47801 cockpit isolation', async ({ browser }) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-cockpit-e2e-'));
  const siteA = path.join(stateDir, 'site-alpha');
  const toolB = path.join(stateDir, 'tool-beta');
  fs.mkdirSync(siteA, { recursive: true });
  fs.mkdirSync(toolB, { recursive: true });

  // Sample read-only projects.yaml (outside Shoal repo)
  const projectsYaml = path.join(stateDir, 'projects.yaml');
  fs.writeFileSync(
    projectsYaml,
    `version: 1
projects:
  - id: site-alpha
    name: Alpha Site
    path: ${siteA.replaceAll('\\', '/')}
    types: [web-site, seo, growth]
    stage: growth
    domain: alpha.example
  - id: tool-beta
    name: Beta Tool
    path: ${toolB.replaceAll('\\', '/')}
    types: [dev-tool]
    stage: active
`,
    'utf8',
  );

  // Sample connector v0 scripts (one healthy read-only summary, one failing to verify degraded isolation)
  const connOk = path.join(stateDir, 'conn-ok.mjs');
  fs.writeFileSync(
    connOk,
    `process.stdout.write(JSON.stringify({
      version: 0,
      ttlSec: 300,
      cards: [{
        id: 'backlinks-summary',
        title: '外链进度总览（只读）',
        summary: '只读 report 汇总：零租约占用，2 条人工待跟进渠道',
        severity: 'ok',
        metrics: [
          { label: 'Live 外链', value: '56', tone: 'ok' },
          { label: '人工待跟进', value: '2', tone: 'warn' }
        ],
        items: [
          { title: 'Alpha Site · 目录补链', subtitle: '待确认邮箱验证', badge: 'human', tone: 'warn' }
        ],
        suggestedPlaybook: { playbookId: 'daily-growth-brief', label: '生成今日增长清单' }
      }]
    }));`,
    'utf8',
  );
  const connBad = path.join(stateDir, 'conn-bad.mjs');
  fs.writeFileSync(connBad, `process.stderr.write('offline connector'); process.exit(1);`, 'utf8');

  // Sample daily growth brief script (produces card + approvalRequest)
  const growthScript = path.join(stateDir, 'daily-growth.mjs');
  fs.writeFileSync(
    growthScript,
    `import fs from 'node:fs';
import path from 'node:path';
fs.writeFileSync(path.join(process.env.SHOAL_ARTIFACTS_DIR, 'growth-checklist.md'), '# 今日增长开局清单\\n- 复核目录提交状态\\n- 准备 1 条社区回复草稿', 'utf8');
process.stdout.write(JSON.stringify({
  summary: '已生成今日增长开局清单（2 项待办）',
  cards: [{
    id: 'growth-today',
    title: '每日增长开局清单',
    summary: '今日优先处理：目录复核 + 社区养号回复',
    severity: 'info',
    items: [
      { title: 'Alpha Site · 到期复盘提醒', subtitle: 'T+14 复盘窗口今日到期', badge: '今日到期', tone: 'warn' },
      { title: '每日增长日志巡检', subtitle: '核对昨日收录与曝光趋势', badge: '例行', tone: 'neutral' }
    ]
  }],
  approvalRequest: {
    title: '确认归档今日增长草稿',
    summary: '请核对下方清单草稿内容后触发确定性归档脚本',
    targetLabel: '本地增长日志',
    ttlSec: 600,
    artifacts: [{ id: 'chk', label: 'growth-checklist.md', relPath: 'growth-checklist.md' }],
    actionPlaybookId: 'commit-growth-draft',
    actionParams: {}
  }
}));`,
    'utf8',
  );

  const actionScript = path.join(stateDir, 'commit-draft.mjs');
  fs.writeFileSync(actionScript, `process.stdout.write(JSON.stringify({ summary: '已按不可变快照完成归档' }));`, 'utf8');

  fs.writeFileSync(
    path.join(stateDir, 'cockpit.json'),
    JSON.stringify({
      version: 1,
      timezone: 'Asia/Shanghai',
      projectsRegistry: {
        path: projectsYaml,
        defaultGroup: { id: 'other', name: '其他', order: 99 },
        groups: [
          { id: 'web', name: '出海站群', order: 1, matchTypes: ['web-site', 'seo', 'growth'] },
          { id: 'tools', name: '工具与基建', order: 2, matchTypes: ['dev-tool'] },
        ],
      },
      connectors: [
        { id: 'queue-ro', name: '队列只读连接器', groupId: 'web', command: [process.execPath, connOk], timeoutMs: 10000 },
        { id: 'broken-conn', name: '离线测试连接器', groupId: 'tools', command: [process.execPath, connBad], timeoutMs: 10000 },
      ],
      playbooks: [
        {
          id: 'daily-growth-brief',
          name: '每日增长开局清单',
          description: '运行只读增长清单扫描并生成审批草稿',
          groupId: 'web',
          kind: 'script',
          riskLevel: 'read',
          command: [process.execPath, growthScript],
          cwd: siteA,
          allowMobile: true,
          paramsSchema: [],
        },
        {
          id: 'site-review-scan',
          name: '站点到期复盘提醒',
          description: '检查各站到期复盘节点',
          groupId: 'web',
          kind: 'script',
          riskLevel: 'read',
          command: [process.execPath, growthScript],
          cwd: siteA,
          allowMobile: true,
          paramsSchema: [],
        },
        {
          id: 'commit-growth-draft',
          name: '确定性归档草稿',
          groupId: 'web',
          kind: 'script',
          riskLevel: 'external',
          approvalOnly: true,
          allowMobileApprove: true,
          lockMode: 'exclusive',
          lockTarget: 'cwd',
          cwd: siteA,
          command: [process.execPath, actionScript],
          paramsSchema: [],
        },
      ],
      schedules: [
        { id: 's-growth', name: '09:00 每日增长开局清单', cron: '0 9 * * *', playbookId: 'daily-growth-brief' },
        { id: 's-review', name: '09:15 站点到期复盘扫描', cron: '15 9 * * *', playbookId: 'site-review-scan' },
      ],
    }),
    'utf8',
  );

  // Seed quota.json to verify real quota pool strip rendering
  fs.writeFileSync(
    path.join(stateDir, 'quota.json'),
    JSON.stringify({
      agy: {
        at: Date.now() - 60_000,
        plan: 'Google',
        windows: [
          { label: '5h', usedPercent: 18, resetsAt: Date.now() + 3_600_000, pool: 'gemini', poolLabel: 'Gemini', primary: true },
          { label: '7d', usedPercent: 86, resetsAt: Date.now() + 86_400_000, pool: '3p', poolLabel: 'Claude & GPT 共享', primary: false },
        ],
      },
      codex: {
        at: Date.now() - 120_000,
        plan: 'Plus',
        windows: [{ label: '5h', usedPercent: 32, resetsAt: Date.now() + 3_600_000, pool: 'codex', poolLabel: 'Codex', primary: true }],
      },
    }),
    'utf8',
  );

  const mainPort = await getFreePort();
  const mobPort = await getFreePort();
  const mainOrigin = `http://127.0.0.1:${mainPort}`;
  const mobOrigin = `http://127.0.0.1:${mobPort}`;

  const child: ChildProcess = spawn(process.execPath, ['server/main.ts', '--port', String(mainPort)], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      WORKBENCH_STATE_DIR: stateDir,
      WORKBENCH_MOBILE_PORT: String(mobPort),
      WORKBENCH_FAKE_AGENT: '1',
    },
    stdio: 'pipe',
  });

  try {
    await waitReady(`${mainOrigin}/api/state`);
    // Register siteA into Shoal store so sidebar shows track grouping & cockpit shows linked project
    await fetch(`${mainOrigin}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: mainOrigin },
      body: JSON.stringify({ name: 'Alpha Site', path: siteA }),
    });
    // Enable mobile gateway
    const mobCfgRes = await fetch(`${mainOrigin}/api/mobile/admin/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: mainOrigin },
      body: JSON.stringify({ enabled: true, lanEnabled: false, keepAwake: false }),
    });
    expect(mobCfgRes.status).toBe(200);

    // 1) Desktop viewport (1440x900)
    const desktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await desktopCtx.newPage();
    await page.goto(mainOrigin);

    // Top bar puts '工作台' FIRST as default landing view, followed by fused '贾维斯' tab (no separate tab-plugins)
    await expect(page.getByTestId('tab-work')).toHaveAttribute('aria-selected', 'true', { timeout: 10_000 });
    await expect(page.getByTestId('tab-cockpit')).toBeVisible();
    await expect(page.getByTestId('tab-plugins')).toHaveCount(0);
    await expect(page.getByTestId('sidebar-group-toggle')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId('side-track-web')).toBeVisible();

    // Verify tab order: '工作台' precedes '贾维斯'
    const workBox = await page.getByTestId('tab-work').boundingBox();
    const jarvisBox = await page.getByTestId('tab-cockpit').boundingBox();
    expect(workBox && jarvisBox && workBox.x < jarvisBox.x).toBe(true);

    // Switch to '贾维斯' fused command hub
    await page.getByTestId('tab-cockpit').click();
    await expect(page.getByTestId('cockpit-view')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId('jarvis-subtab-overview')).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('butler-brief')).toBeVisible();
    await expect(page.getByTestId('butler-cmdbar')).toBeVisible();

    // Quick-add a today todo via the command bar
    await page.getByTestId('butler-cmd-input').fill('核对今日增长指标');
    await page.getByTestId('butler-cmd-submit').click();
    await expect(page.getByTestId('butler-todos').getByText('核对今日增长指标')).toBeVisible({ timeout: 10_000 });

    // Open Projects Drawer to verify read-only track grouping across all tracks
    await page.getByTestId('butler-open-projects-drawer').click();
    await expect(page.getByTestId('butler-drawer-projects')).toBeVisible();
    await expect(page.getByTestId('cockpit-track-web')).toBeVisible();
    await expect(page.getByTestId('cockpit-track-tools')).toBeVisible();
    await page.getByTestId('butler-drawer-projects').getByRole('button', { name: '关闭' }).click();

    // Refresh connectors -> degraded connector surfaces cleanly into converged L1 inbox without noisy pulse wall
    await page.getByTestId('cockpit-refresh-connectors').click();
    await expect(page.getByTestId('butler-decisions').getByText('离线测试连接器 · 连接器异常')).toBeVisible({ timeout: 10_000 });

    // Trigger daily-growth-brief playbook -> generates pending approval card in L1 inbox
    await page.getByTestId('playbook-btn-daily-growth-brief').first().click();
    await page.getByRole('button', { name: '确认发车' }).click();
    await expect(page.getByText('确认归档今日增长草稿')).toBeVisible({ timeout: 10_000 });

    // Verify desktop 2-step approval works cleanly (runId/version/contentSha256/nonce contract), then trigger a fresh one for mobile verification
    await page.getByRole('button', { name: '通过并执行' }).first().click();
    await page.getByRole('button', { name: '确认产物无误并执行' }).first().click();
    await expect(page.getByText('确认归档今日增长草稿')).toHaveCount(0, { timeout: 10_000 });

    await page.getByTestId('playbook-btn-daily-growth-brief').first().click();
    await page.getByRole('button', { name: '确认发车' }).click();
    await expect(page.getByText('确认归档今日增长草稿')).toBeVisible({ timeout: 10_000 });

    // Verify zero horizontal overflow at both 1440px and 1200px desktop viewports
    const overflow1440 = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
    expect(overflow1440).toBe(false);
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.waitForTimeout(150);
    const overflow1200 = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
    expect(overflow1200).toBe(false);
    await page.setViewportSize({ width: 1440, height: 900 });

    // Capture desktop screenshot for visual inspection
    await page.screenshot({ path: path.join(OUT, '01-desktop-cockpit.png'), fullPage: false });

    // 2) Mobile viewport (390x844) — pair device, verify cockpit safe mode, hidden free new-task button, approval & instant revoke
    const startPair = (await (await fetch(`${mainOrigin}/api/mobile/admin/pair/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: mainOrigin },
      body: '{}',
    })).json()) as { activePair: { pairUrl: string } };
    const pairToken = startPair.activePair.pairUrl.split('#pair=')[1];

    const mobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const mobPage = await mobileCtx.newPage();
    await mobPage.goto(`${mobOrigin}/#pair=${pairToken}`);
    await expect(mobPage.getByTestId('mobile-claim-code')).toBeVisible({ timeout: 10_000 });
    const code = (await mobPage.getByTestId('mobile-claim-code').innerText()).trim();

    await fetch(`${mainOrigin}/api/mobile/admin/pair/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: mainOrigin },
      body: JSON.stringify({ code }),
    });

    await expect(mobPage.getByTestId('mobile-cockpit')).toBeVisible({ timeout: 10_000 });
    await expect(mobPage.getByTestId('mobile-butler-brief')).toBeVisible();
    await expect(mobPage.getByTestId('mobile-capture-bar')).toBeVisible();
    // Free task creation button MUST be hidden in cockpit mode
    await expect(mobPage.getByTestId('mobile-new-task-btn')).toHaveCount(0);
    await expect(mobPage.getByText('确认归档今日增长草稿')).toBeVisible();
    await expect(mobPage.getByText('核对今日增长指标')).toBeVisible();
    await expect(mobPage.getByText('离线测试连接器 · 连接器异常')).toBeVisible();

    // Check zero horizontal overflow on 390px viewport
    const overflow = await mobPage.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
    expect(overflow).toBe(false);

    await mobPage.screenshot({ path: path.join(OUT, '02-mobile-cockpit.png'), fullPage: false });

    // Approve directly from mobile with 2-step confirmation -> succeeds and disappears from pending approvals
    await mobPage.getByRole('button', { name: '通过' }).first().click();
    await mobPage.getByRole('button', { name: '确认通过并执行' }).click();
    await expect(mobPage.getByText('确认归档今日增长草稿')).toHaveCount(0, { timeout: 10_000 });

    // Revoke all devices from desktop -> mobile immediately drops back to pair screen
    await fetch(`${mainOrigin}/api/mobile/admin/devices/revoke-all`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: mainOrigin },
      body: '{}',
    });
    await expect(mobPage.getByTestId('mobile-pair-screen')).toBeVisible({ timeout: 10_000 });

    await mobileCtx.close();
    await desktopCtx.close();
  } finally {
    child.kill();
    await new Promise(r => setTimeout(r, 300));
    try {
      fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    } catch {
      // ignore transient Windows file handle during child exit
    }
  }
});

test('Clean install without cockpit.json hides Butler tab by default and toggles via Settings', async ({ browser }) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-clean-e2e-'));
  const port = await getFreePort();
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['server/main.ts', '--port', String(port)], {
    cwd: process.cwd(),
    env: { ...process.env, WORKBENCH_STATE_DIR: stateDir, WORKBENCH_FAKE_AGENT: '1' },
    stdio: 'pipe',
  });

  try {
    await waitReady(`${origin}/api/state`);
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    await page.goto(origin);

    // Clean install: Workbench is active and Butler tab is hidden
    await expect(page.getByTestId('tab-work')).toHaveAttribute('aria-selected', 'true', { timeout: 10_000 });
    await expect(page.getByTestId('tab-cockpit')).toHaveCount(0);

    // Open Settings -> toggle "显示个人管家页签" on -> Butler tab appears immediately
    await page.getByTestId('tab-settings').click();
    const toggle = page.getByTestId('setting-show-cockpit');
    await expect(toggle).toBeVisible();
    await expect(toggle).not.toBeChecked();
    await page.screenshot({ path: path.join(OUT, '03-clean-settings-toggle.png'), fullPage: false });

    await toggle.click();
    await expect(page.getByTestId('tab-cockpit')).toBeVisible({ timeout: 5_000 });
    await page.getByTestId('tab-cockpit').click();
    await expect(page.getByTestId('cockpit-view')).toBeVisible();

    // Turn it back off -> Butler tab disappears and view returns cleanly
    await page.getByTestId('tab-settings').click();
    await toggle.click();
    await expect(page.getByTestId('tab-cockpit')).toHaveCount(0, { timeout: 5_000 });

    await ctx.close();
  } finally {
    child.kill();
    await new Promise(r => setTimeout(r, 300));
    try {
      fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    } catch {
      // ignore transient Windows file handle during child exit
    }
  }
});
