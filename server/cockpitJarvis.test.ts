import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createCockpitController,
  projectCockpitSnapshotForMobile,
  projectJarvisSiteLaunchForMobile,
} from './cockpit.ts';
import { loadCockpitConfig } from './cockpitConfig.ts';
import { buildJarvisSnapshot, JarvisSiteProbeManager, JarvisSnoozeStore } from './cockpitJarvis.ts';
import type { CockpitRunRecord } from './cockpitRuns.ts';
import type { Project, SessionInfo, Task } from '../shared/protocol.ts';

const tmpDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors on windows
    }
  }
});

function createDailyChecklistSite(
  baseDir: string,
  name: string,
  probeFileName?: string,
  probePayload?: Record<string, unknown>,
  trusted = true,
): string {
  const siteDir = path.join(baseDir, name);
  fs.mkdirSync(path.join(siteDir, '.agent', 'skills', 'daily-checklist', 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(siteDir, '.agent', 'skills', 'daily-checklist', 'SKILL.md'), `# ${name} daily-checklist\n`);
  fs.writeFileSync(
    path.join(siteDir, '.agent', 'skills', 'daily-checklist', 'scripts', 'run-daily-probes.mjs'),
    `process.exit(0);\n`,
  );
  if (trusted) {
    fs.mkdirSync(path.join(siteDir, 'docs', 'growth'), { recursive: true });
    fs.writeFileSync(path.join(siteDir, 'docs', 'growth', 'growth-state.json'), JSON.stringify({ domain: `${name}.test`, tier: 'Scale' }));
  }
  if (probeFileName && probePayload) {
    fs.mkdirSync(path.join(siteDir, '.tmp', 'daily-checklist'), { recursive: true });
    fs.writeFileSync(path.join(siteDir, '.tmp', 'daily-checklist', probeFileName), JSON.stringify(probePayload, null, 2));
  }
  return siteDir;
}

describe('Jarvis L0-L3 convergence, zombie filtering, one-click launch & mobile redaction', () => {
  it('discovers daily-checklist sites, folds passive green sites, promotes ALERT to L1, supports snooze/unsnooze, launches every site in one batch with a per-site mutex & redacts mobile', async () => {
    const root = makeTmpDir('shoal-jarvis-test-');
    const stateDir = path.join(root, 'state');
    const kbDir = path.join(root, 'knowledge-base');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(path.join(kbDir, 'work'), { recursive: true });
    fs.mkdirSync(path.join(kbDir, 'learning'), { recursive: true });

    const fixedNow = Date.parse('2026-12-21T02:00:00Z'); // 2026-12-21 10:00 Asia/Shanghai
    const today = '2026-12-21';

    fs.writeFileSync(path.join(kbDir, 'work', 'projects.yaml'), 'version: 1\nprojects: []\n');
    fs.writeFileSync(
      path.join(kbDir, 'learning', 'progress.json'),
      JSON.stringify({
        items: {
          sample_book: { status: 'learning', progress_pct: 25, updated_at: '2026-12-20T10:00:00Z' },
        },
      }),
    );
    fs.writeFileSync(
      path.join(kbDir, 'learning', 'course_progress.json'),
      JSON.stringify({
        courses: {
          'sample-course': {
            done: { a: '2026-11-01Z', b: '2026-11-02Z' },
            last: { stage_id: 's0', at: '2026-12-05T10:00:00Z' },
          },
        },
      }),
    );

    const siteGreen = createDailyChecklistSite(root, 'site-green', `${today}.json`, {
      overall_status: 'GREEN',
      today_schedule_rule: '0 分钟人工干预，仅报警时处置',
      alerts: [],
      warnings: [],
    });
    const siteAlert = createDailyChecklistSite(root, 'site-alert', `${today}-public.json`, {
      overall_status: 'ALERT',
      alerts: ['首页 /api/health 返回 503'],
      warnings: [],
    });
    const siteWarn1 = createDailyChecklistSite(root, 'site-warn-1', `${today}.json`, {
      overall_status: 'WARN',
      warnings: ['DFY 在途接近阈值'],
      alerts: [],
    });
    const siteWarn2 = createDailyChecklistSite(root, 'site-warn-2', `${today}.json`, {
      overall_status: 'WARN',
      warnings: ['GSC 延迟 3 天'],
      alerts: [],
    });
    const siteWarn3 = createDailyChecklistSite(root, 'site-warn-3', `${today}.json`, {
      overall_status: 'WARN',
      warnings: ['检查点到期'],
      alerts: [],
    });

    // Connector script emitting: quiet source warn (must NOT enter L1 or get a badge), links anomaly (MUST enter L1 + its plugin badge)
    const connDir = path.join(root, 'conns');
    fs.mkdirSync(connDir, { recursive: true });
    const linksScript = path.join(connDir, 'lb.mjs');
    fs.writeFileSync(
      linksScript,
      `process.stdout.write(JSON.stringify({ version: 0, schemaVersion: 'shoal.connector.v0', generatedAt: ${fixedNow}, cards: [{ id: 'links-anomaly-guard', title: '链接异常看门狗', summary: '1项异常', severity: 'urgent', groupId: 'sites', items: [{ title: '外链 Bot 异常：铺链中断', subtitle: '需排查 ${root.replace(/\\/g, '/')}', badge: '外链异常', tone: 'danger', category: 'backlink_anomaly', pluginId: 'links', pluginRoute: '#/' }] }] }));`,
    );
    const notesScript = path.join(connDir, 'notes.mjs');
    fs.writeFileSync(
      notesScript,
      `process.stdout.write(JSON.stringify({ version: 0, schemaVersion: 'shoal.connector.v0', generatedAt: ${fixedNow}, cards: [{ id: 'notes-pulse', title: '笔记库', summary: '手册过期', severity: 'warn', groupId: 'infra', items: [{ title: '编译避坑手册已过期', subtitle: '需重编', badge: '手册过期', tone: 'warn' }] }] }));`,
    );
    const disabledScript = path.join(connDir, 'disabled-legacy.mjs');
    fs.writeFileSync(
      disabledScript,
      `process.stdout.write(JSON.stringify({ version: 0, schemaVersion: 'shoal.playbook.v0', summary: 'old', cards: [{ id: 'zombie-card', title: '僵尸旧卡', summary: '不应回流', severity: 'warn', groupId: 'sites' }] }));`,
    );

    fs.writeFileSync(
      path.join(stateDir, 'cockpit.json'),
      JSON.stringify({
        version: 1,
        timezone: 'Asia/Shanghai',
        assistant: { name: '贾维斯', briefingAiEnabled: false },
        projectsRegistry: { path: path.join(kbDir, 'work', 'projects.yaml'), groups: [] },
        plugins: [
          { id: 'links', name: '链接看板', shortName: '链接', url: 'http://127.0.0.1:9/' },
          { id: 'notes', name: '笔记库', url: 'http://127.0.0.1:9/', quiet: true },
        ],
        jarvis: {
          daily: { label: '每日巡检', intro: 'INTRO-LINE', rules: 'RULES-LINE' },
          sources: [
            { id: 'notes', sourceIds: ['notes-memory'], quiet: true, pluginId: 'notes' },
            { id: 'links', sourceIds: ['links*'], tones: ['danger'], rules: [{ category: 'backlink_anomaly' }], pluginId: 'links', pluginRoute: '#/', pluginLabel: '看链接' },
          ],
          study: [
            { id: 'book', label: '读书', file: path.join(kbDir, 'learning', 'progress.json'), titles: { sample_book: '示例书' }, pluginId: 'notes', pluginRoute: '#/learning', prompt: '伴读 {{title}}' },
            { id: 'course', label: '课程', file: path.join(kbDir, 'learning', 'course_progress.json'), format: 'courses', pluginId: 'notes', pluginRoute: '#/course' },
          ],
        },
        connectors: [
          { id: 'links-anomaly', name: '链接异常', groupId: 'sites', command: [process.execPath, linksScript], enabled: true },
          { id: 'notes-memory', name: '笔记', groupId: 'infra', command: [process.execPath, notesScript], enabled: true },
        ],
        playbooks: [
          {
            id: 'legacy-scan',
            name: '已停用扫描',
            description: 'disabled schedule playbook',
            groupId: 'sites',
            kind: 'script',
            riskLevel: 'read',
            lockMode: 'none',
            allowMobile: true,
            command: [process.execPath, disabledScript],
            paramsSchema: [],
          },
          {
            id: 'launch-daily-cli',
            name: '发车：每日任务',
            description: 'daily',
            groupId: 'sites',
            kind: 'cli_session',
            riskLevel: 'write-local',
            lockMode: 'exclusive',
            allowMobile: true,
            agent: 'fake',
            promptTemplate: 'run {{projectName}}',
            paramsSchema: [{ name: 'projectId', label: '项目', type: 'projectId', required: true }],
          },
        ],
        schedules: [
          {
            id: 'disabled-sched',
            name: '已停用计划',
            cron: '0 9 * * *',
            playbookId: 'legacy-scan',
            params: {},
            misfirePolicy: 'skip',
            enabled: false,
          },
        ],
      }),
    );

    const projects: Project[] = [
      { id: 'p-green', name: 'GreenSite', path: siteGreen, createdAt: fixedNow },
      { id: 'p-alert', name: 'AlertSite', path: siteAlert, createdAt: fixedNow },
      { id: 'p-w1', name: 'WarnSite1', path: siteWarn1, createdAt: fixedNow },
      { id: 'p-w2', name: 'WarnSite2', path: siteWarn2, createdAt: fixedNow },
      { id: 'p-w3', name: 'WarnSite3', path: siteWarn3, createdAt: fixedNow },
    ];
    const tasks: Task[] = [];
    const sessions: SessionInfo[] = [];
    let taskSeq = 0;

    const ctrl = createCockpitController({
      stateDir,
      getProjects: () => projects,
      getTasks: () => tasks,
      getSessions: () => sessions,
      getQuotas: () => ({}),
      getAvailableAgents: () => ['fake', 'agy', 'codex'],
      getActiveSessions: () => [],
      createTask: (body) => {
        taskSeq += 1;
        const tid = `t-${taskSeq}`;
        const sid = `s-${taskSeq}`;
        const task: Task = {
          id: tid,
          projectId: String(body.projectId),
          title: String(body.title ?? 'task'),
          prompt: String(body.prompt ?? ''),
          titleAuto: false,
          color: '#78b3ff',
          agent: String(body.agent ?? 'fake') as Task['agent'],
          phase: 'active',
          phaseSince: fixedNow,
          sessionId: sid,
          createdAt: fixedNow,
        };
        const session: SessionInfo = {
          id: sid,
          taskId: tid,
          agent: String(body.agent ?? 'fake') as SessionInfo['agent'],
          nativeSessionId: null,
          status: 'working',
          statusSince: fixedNow,
          startedAt: fixedNow,
          exitCode: null,
          cols: 120,
          rows: 36,
        };
        tasks.push(task);
        sessions.push(session);
        return { task, session };
      },
      broadcastCockpit: () => {},
      now: () => fixedNow,
      startTimers: false,
    });

    // Seed a zombie historical run from disabled schedule -> MUST NOT resurrect into snap.cards!
    ctrl.runs.saveRun({
      version: 1,
      runId: 'run_zombie_1',
      playbookId: 'legacy-scan',
      playbookName: '已停用扫描',
      kind: 'script',
      riskLevel: 'read',
      lockMode: 'none',
      trigger: { source: 'scheduler', actorId: 'scheduler', scheduleId: 'disabled-sched' },
      params: {},
      groupId: 'sites',
      status: 'succeeded',
      createdAt: fixedNow - 3600_000,
      finishedAt: fixedNow - 3500_000,
      cards: [{ id: 'zombie-card', title: '僵尸旧卡', summary: '旧卡', severity: 'warn', groupId: 'sites' }],
    });

    await ctrl.connectors.refreshAll({ force: true });
    const snap = ctrl.snapshot();

    // 1) Assistant name & zombie card filtering
    expect(snap.assistantName).toBe('贾维斯');
    expect(snap.cards.some(c => c.id === 'zombie-card')).toBe(false);

    // 2) Jarvis L1 convergence & quiet-source zero-badge invariant
    const jarvis = snap.jarvis!;
    expect(jarvis).toBeDefined();
    expect(jarvis.decisions.some(d => d.source === 'links')).toBe(true);
    expect(jarvis.decisions.some(d => d.source === 'site-probe' && d.projectId === 'p-alert')).toBe(true);
    expect(jarvis.decisions.some(d => d.source === 'notes')).toBe(false); // quiet sources never enter L1
    expect(jarvis.pluginBadges?.['links']?.count).toBe(1);
    expect(jarvis.pluginBadges?.['notes']?.count).toBe(0);
    expect(jarvis.pluginBadges?.['notes']?.tone).toBe('none');

    // 3) L2 Launchpad classification: passive green folded, alert/warn need attention
    const greenEntry = jarvis.launchpad.find(s => s.projectId === 'p-green')!;
    const alertEntry = jarvis.launchpad.find(s => s.projectId === 'p-alert')!;
    expect(greenEntry.probeStatus).toBe('green');
    expect(greenEntry.needsAttention).toBe(false);
    expect(alertEntry.probeStatus).toBe('alert');
    expect(alertEntry.needsAttention).toBe(true);

    // 4) Serene Sanctuary Study items loaded from knowledge-base
    expect(jarvis.study.map(s => s.id)).toEqual(['book', 'course']);
    expect(jarvis.study[0]).toMatchObject({ title: '示例书', prompt: '伴读 示例书' });
    expect(jarvis.study[1].title).toBe('sample-course'); // no configured title: the raw id
    expect(snap.plugins?.find(p => p.id === 'links')?.shortName).toBe('链接');
    expect(snap.plugins?.find(p => p.id === 'notes')?.quiet).toBe(true);
    expect(jarvis.study[0].pluginRoute).toBe('#/learning');
    expect(jarvis.study[1].pluginRoute).toBe('#/course');

    // 5) Snooze & Unsnooze L1 decision
    const lbDecision = jarvis.decisions.find(d => d.source === 'links')!;
    const afterSnooze = ctrl.snoozeJarvisDecision({ id: lbDecision.id, mode: '4h', source: 'desktop', actorId: 'desktop' });
    expect(afterSnooze.jarvis!.decisions.some(d => d.id === lbDecision.id)).toBe(false);
    expect(afterSnooze.jarvis!.snoozedCount).toBe(1);
    const afterUnsnooze = ctrl.unsnoozeJarvisDecision({ source: 'desktop', actorId: 'desktop' });
    expect(afterUnsnooze.jarvis!.decisions.some(d => d.id === lbDecision.id)).toBe(true);
    expect(afterUnsnooze.jarvis!.snoozedCount).toBe(0);

    // 6) One-click batch launch: every selected site starts at once + single-target mutex (already_running)
    const batch1 = ctrl.launchJarvisSite({
      projectIds: ['p-alert', 'p-w1', 'p-w2', 'p-w3'],
      agent: 'fake',
      source: 'desktop',
      actorId: 'desktop',
    });
    expect(batch1.startedCount).toBe(4);
    expect(batch1.failedCount).toBe(0);
    expect(tasks[0].title).toContain('每日巡检 · ');
    expect(tasks[0].prompt).toContain('INTRO-LINE');
    expect(tasks[0].prompt).toContain('RULES-LINE');
    expect(batch1.results.map(r => r.status)).toEqual(['started', 'started', 'started', 'started']);

    const relaunch = ctrl.launchJarvisSite({
      projectIds: ['p-alert'],
      agent: 'fake',
      source: 'desktop',
      actorId: 'desktop',
    });
    expect(relaunch.startedCount).toBe(0);
    expect(relaunch.alreadyRunningCount).toBe(1);
    expect(relaunch.results[0].sessionId).toBeTruthy();

    // 6b) review + idle live session STILL blocks same-site relaunch
    const alertTask = tasks.find(t => t.projectId === 'p-alert')!;
    const alertSess = sessions.find(s => s.taskId === alertTask.id)!;
    alertTask.phase = 'review';
    alertSess.status = 'idle';
    const dupReviewIdle = ctrl.launchJarvisSite({
      projectIds: ['p-alert'],
      agent: 'fake',
      source: 'desktop',
      actorId: 'desktop',
    });
    expect(dupReviewIdle.startedCount).toBe(0);
    expect(dupReviewIdle.alreadyRunningCount).toBe(1);

    // Once that session has exited, the site can launch again even though the other three are still running
    alertSess.status = 'exited';
    const nextBatch = ctrl.launchJarvisSite({
      projectIds: ['p-alert', 'p-w3'],
      agent: 'fake',
      source: 'desktop',
      actorId: 'desktop',
    });
    expect(nextBatch.startedCount).toBe(1);
    expect(nextBatch.alreadyRunningCount).toBe(1);

    // 6c) Mobile launch rejects non-discovered arbitrary projectId & redacts failed launch UNC error messages
    projects.push({ id: 'p-arbitrary', name: 'ArbitraryRepo', path: root, createdAt: fixedNow });
    const mobBlocked = ctrl.launchJarvisSite({
      projectIds: ['p-arbitrary'],
      agent: 'fake',
      source: 'mobile',
      actorId: 'mob-1',
    });
    expect(mobBlocked.startedCount).toBe(0);
    expect(mobBlocked.failedCount).toBe(1);
    const mobRedactedUnc = projectJarvisSiteLaunchForMobile({
      startedCount: 0,
      alreadyRunningCount: 0,
      failedCount: 1,
      results: [{
        projectId: 'p-w1',
        projectName: 'WarnSite1',
        agent: 'fake',
        status: 'failed',
        message: 'spawn EACCES \\\\nas-internal\\secret\\key.pem',
      }],
    });
    expect(mobRedactedUnc.results[0].message).not.toContain('nas-internal');
    expect(mobRedactedUnc.results[0].message).toBe('发车失败，请在桌面端查看详情');

    // 7) Mobile redaction: strips pluginId, pluginRoute, pluginBadges, linkedSessionId & sessionId
    const mobSnap = projectCockpitSnapshotForMobile(ctrl.snapshot(), s => s.replaceAll(root.replace(/\\/g, '/'), '[REDACTED]'));
    expect(mobSnap.jarvis).toBeDefined();
    expect(mobSnap.jarvis!.pluginBadges).toBeUndefined();
    for (const d of mobSnap.jarvis!.decisions) {
      expect(d.pluginId).toBeUndefined();
      expect(d.pluginRoute).toBeUndefined();
      expect(d.linkedSessionId).toBeUndefined();
      expect(d.detail ?? '').not.toContain(root.replace(/\\/g, '/'));
    }
    for (const st of mobSnap.jarvis!.study) {
      expect(st.pluginId).toBeUndefined();
      expect(st.pluginRoute).toBeUndefined();
      expect(st.prompt).toBeUndefined();
    }
    const mobLaunch = projectJarvisSiteLaunchForMobile(relaunch);
    expect(mobLaunch.results[0].sessionId).toBeUndefined();

    await ctrl.shutdown();
  });

  it('counts only rows that need the user, exposes source metrics, and lets a broken connector be retried on desktop only', async () => {
    const root = makeTmpDir('shoal-jarvis-pulse-');
    const stateDir = path.join(root, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const now = Date.parse('2026-12-20T10:00:00+08:00');
    const okScript = path.join(root, 'ok.mjs');
    fs.writeFileSync(okScript, `process.stdout.write(JSON.stringify({ version: 0, generatedAt: ${now}, cards: [{ id: 'posts', title: '发布', summary: 's', severity: 'warn', groupId: 'a', metrics: [{ label: '已发', value: '9' }], items: [{ title: '该更新了', tone: 'warn' }, { title: '周五排期', tone: 'neutral' }, { title: '例行检查', tone: 'neutral', dedupeKey: 'check' }, { title: '检查失败', tone: 'warn', dedupeKey: 'check' }] }] }));`);
    const quietScript = path.join(root, 'quiet.mjs');
    fs.writeFileSync(quietScript, `process.stdout.write(JSON.stringify({ version: 0, generatedAt: ${now}, cards: [{ id: 'aa-lib', title: '资料', summary: 's', severity: 'warn', groupId: 'a', metrics: [{ label: '条目', value: '3' }] }] }));`);
    const badScript = path.join(root, 'bad.mjs');
    fs.writeFileSync(badScript, 'process.stdout.write("{}");');
    fs.writeFileSync(path.join(stateDir, 'cockpit.json'), JSON.stringify({
      version: 1,
      timezone: 'Asia/Shanghai',
      assistant: { briefingAiEnabled: false },
      plugins: [{ id: 'posts', name: '发布看板', url: 'http://127.0.0.1:9/' }],
      jarvis: {
        sources: [
          { id: 'lib', sourceIds: ['lib'], quiet: true },
          { id: 'posts', sourceIds: ['posts'], cardSeverities: ['warn'], pluginId: 'posts', pluginRoute: '#/p' },
        ],
      },
      connectors: [
        { id: 'lib', name: '资料', groupId: 'a', command: [process.execPath, quietScript], enabled: true },
        { id: 'posts', name: '发布', groupId: 'a', command: [process.execPath, okScript], enabled: true },
        { id: 'broken', name: '坏源', groupId: 'a', command: [process.execPath, badScript], enabled: true },
      ],
    }));
    const HOUR = 3600_000;
    const mk = (id: string, phase: Task['phase'], ageMs: number, status: SessionInfo['status']): [Task, SessionInfo] => [
      { id, projectId: 'p', title: id, prompt: '', titleAuto: false, color: '#fff', agent: 'fake', phase, phaseSince: now - ageMs, sessionId: `s-${id}`, createdAt: now - ageMs },
      { id: `s-${id}`, taskId: id, agent: 'fake', nativeSessionId: null, status, statusSince: now - ageMs, startedAt: now - ageMs, exitCode: null, cols: 80, rows: 24 },
    ];
    const pairs = [
      mk('asking', 'active', HOUR, 'needs_you'), // counts
      mk('delivered', 'review', HOUR, 'exited'), // counts
      mk('old-delivery', 'review', 72 * HOUR, 'exited'), // backlog
      mk('accepted', 'approved', HOUR, 'needs_you'), // finished; its idle prompt is not a to-do
      mk('busy', 'active', HOUR, 'working'),
    ];
    const ctrl = createCockpitController({
      stateDir,
      getProjects: () => [{ id: 'p', name: 'P', path: root, createdAt: now }],
      getTasks: () => pairs.map(x => x[0]),
      getSessions: () => pairs.map(x => x[1]),
      getQuotas: () => ({}),
      getAvailableAgents: () => ['fake'],
      getActiveSessions: () => [],
      createTask: () => { throw new Error('unused'); },
      broadcastCockpit: () => {},
      now: () => now,
      startTimers: false,
    });
    await ctrl.connectors.refreshAll({ force: true });
    ctrl.locks.tryAcquireExclusiveLock({ lockKey: 'repo', runId: 'gone', now });
    ctrl.locks.markLockTainted('repo', 'test', 'gone');
    const snap = ctrl.snapshot();
    const jarvis = snap.jarvis!;

    // Same dedupeKey: the later alert replaces the routine row instead of being dropped
    expect(jarvis.decisions.find(d => d.title === '检查失败')?.severity).toBe('warn');
    expect(jarvis.decisions.some(d => d.title === '例行检查')).toBe(false);
    // Clients need the expiry instant: nothing re-broadcasts the snapshot when a cache expires
    const posts = snap.connectors.find(c => c.id === 'posts')!;
    expect(posts.stale).toBe(false);
    expect(posts.staleAt).toBeGreaterThan(posts.lastSuccessAt!);

    expect(jarvis.decisions.map(d => [d.title, d.severity])).toEqual(expect.arrayContaining([['该更新了', 'warn'], ['周五排期', 'info']]));
    expect(jarvis.decisions.at(-1)?.title).toBe('周五排期');
    expect(jarvis.decisions.find(d => d.badge === '采集异常')?.connectorId).toBe('broken');
    // 2 tasks + 该更新了 + 检查失败 + broken connector + orphan tainted lock; the routine item is named separately
    expect(jarvis.actionableTotal).toBe(6);
    expect(jarvis.desktopOnlyTotal).toBe(1); // the lock
    expect(jarvis.allClear).toBe(false);
    expect(jarvis.headline).toContain('6 件要你处理');
    expect(jarvis.headline).toContain('1 项例行');
    expect(jarvis.pluginBadges?.posts).toMatchObject({ count: 2, tone: 'warn' });
    expect(jarvis.pulse?.map(p => p.cardId)).toEqual(['posts', 'aa-lib']); // quiet source last
    expect(jarvis.pulse?.[0]).toMatchObject({ metrics: [{ label: '已发', value: '9' }], pluginId: 'posts', pluginRoute: '#/p' });
    expect(jarvis.pulse?.[1].quiet).toBe(true);

    const mob = projectCockpitSnapshotForMobile(snap, s => s).jarvis!;
    expect(mob.pulse).toBeUndefined();
    expect(mob.actionableTotal).toBe(6);
    expect(mob.desktopOnlyTotal).toBe(1);
    // A missed schedule whose playbook is not allowed on mobile is filtered out there, so it is named by count
    const missed = { missedCount: 1, latestSlotKey: 'k', dismissed: false } as unknown as NonNullable<(typeof snap.schedules)[number]['missed']>;
    const schedule = { id: 's1', name: 's1', cron: '0 9 * * *', playbookId: 'desk', playbookName: 'desk', groupId: 'a', enabled: true, misfirePolicy: 'skip', graceWindowSec: 0, missed } as (typeof snap.schedules)[number];
    const mobMissed = projectCockpitSnapshotForMobile({ ...snap, schedules: [schedule] }, s => s);
    expect(mobMissed.schedules).toEqual([]);
    expect(mobMissed.jarvis!.desktopOnlyTotal).toBe(2);
    expect(mob.decisions.every(d => d.connectorId === undefined)).toBe(true);
    await ctrl.shutdown();
  });

  it('keeps card-level quiet sources silent when their connector fails, and brings a snoozed row back once it gets worse', async () => {
    const root = makeTmpDir('shoal-jarvis-quiet-');
    const stateDir = path.join(root, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const now = Date.parse('2026-12-20T10:00:00+08:00');
    const card = (id: string, items: unknown[] = []) => ({ id, title: id, summary: 's', severity: 'warn', groupId: 'a', items });
    const write = (name: string, cards: unknown[] | null) =>
      fs.writeFileSync(path.join(root, `${name}.mjs`), `process.stdout.write(${JSON.stringify(cards ? JSON.stringify({ version: 0, generatedAt: now, cards }) : '{}')});`);
    const check = (tone: string) => [card('main', [{ title: '检查', tone, badge: '到期', category: 'review_due', dedupeKey: 'check' }])];
    write('hushed', [card('lib')]);
    write('mixed', [card('lib'), { ...card('extra'), updatedAt: now - 1000 }]);
    write('newer', [card('extra')]); // wins the cross-source dedupe, leaving `mixed` with only its quiet card
    write('work', check('neutral'));
    const connector = (id: string) => ({ id, name: id, groupId: 'a', command: [process.execPath, path.join(root, `${id}.mjs`)], enabled: true });
    fs.writeFileSync(path.join(stateDir, 'cockpit.json'), JSON.stringify({
      version: 1,
      timezone: 'Asia/Shanghai',
      assistant: { briefingAiEnabled: false },
      jarvis: { sources: [{ id: 'lib', cardIds: ['lib'], quiet: true }, { id: 'work', sourceIds: ['work'], cardSeverities: ['warn'] }] },
      connectors: ['hushed', 'mixed', 'newer', 'work'].map(connector),
    }));
    const ctrl = createCockpitController({
      stateDir,
      getProjects: () => [],
      getTasks: () => [],
      getSessions: () => [],
      getQuotas: () => ({}),
      getAvailableAgents: () => ['fake'],
      getActiveSessions: () => [],
      createTask: () => { throw new Error('unused'); },
      broadcastCockpit: () => {},
      now: () => now,
      startTimers: false,
    });
    const actor = { source: 'desktop', actorId: 'desktop' } as const;
    await ctrl.connectors.refreshAll({ force: true });
    const routine = ctrl.snapshot().jarvis!.decisions.find(d => d.title === '检查')!;
    expect(routine.severity).toBe('info');
    expect(ctrl.snapshot().cards.filter(c => c.id === 'extra').map(c => c.sourceId)).toEqual(['newer']);
    expect(ctrl.snapshot().jarvis!.reviewLaunch).toBeUndefined(); // a routine review does not light the strip
    const snoozed = ctrl.snoozeJarvisDecision({ id: routine.id, mode: '4h', ...actor }).jarvis!;
    expect(snoozed.decisions.some(d => d.id === routine.id)).toBe(false);

    write('hushed', null);
    write('mixed', null);
    write('work', check('warn'));
    await ctrl.connectors.refreshAll({ force: true });
    const after = ctrl.snapshot().jarvis!;
    expect(after.decisions.filter(d => d.badge === '采集异常').map(d => d.connectorId)).toEqual(['mixed']);
    expect(after.decisions.find(d => d.id === routine.id)?.severity).toBe('warn');
    expect(after.reviewLaunch?.dueCount).toBe(1);
    // A click on a screen still showing the routine row does not put off the alert that replaced it
    const late = ctrl.snoozeJarvisDecision({ id: routine.id, mode: '4h', severity: 'info', ...actor }).jarvis!;
    expect(late.decisions.some(d => d.id === routine.id)).toBe(true);
    // Snoozed at its new level, it stays away and no longer lights the strip
    const again = ctrl.snoozeJarvisDecision({ id: routine.id, mode: '4h', severity: 'warn', ...actor }).jarvis!;
    expect(again.reviewLaunch).toBeUndefined();
    expect(again.decisions.some(d => d.id === routine.id)).toBe(false);
    await ctrl.shutdown();
  });

  it('keeps a site with a due checkpoint open after its daily run, but lets a plain warning rest', () => {
    const root = makeTmpDir('shoal-jarvis-checkpoint-');
    const now = Date.parse('2026-12-21T02:00:00Z');
    const due = createDailyChecklistSite(root, 'due', '2026-12-21.json', {
      overall_status: 'GREEN',
      upcoming_checkpoints: [{ date: '2026-12-21', label: 'T+14 复盘', days_left: 0 }],
    });
    const plain = createDailyChecklistSite(root, 'plain', '2026-12-21.json', { overall_status: 'WARN', warnings: ['延迟'] });
    const projects: Project[] = [
      { id: 'due', name: 'Due', path: due, createdAt: now },
      { id: 'plain', name: 'Plain', path: plain, createdAt: now },
    ];
    const config = loadCockpitConfig(path.join(root, 'state'));
    const jarvis = buildJarvisSnapshot({
      now,
      timezone: 'Asia/Shanghai',
      config,
      projects,
      tasks: [],
      sessions: [],
      projectLinks: {},
      cards: [],
      connectorCards: [],
      playbooks: [],
      allRuns: projects.map(p => ({ runId: p.id, projectId: p.id, playbookId: config.jarvis.daily.playbookId, status: 'succeeded', createdAt: now }) as CockpitRunRecord),
      pendingApprovalCount: 0,
      missedScheduleCount: 0,
      stalledRunCount: 0,
      orphanTaintedLockCount: 0,
      needsYouTaskCount: 0,
      probeManager: new JarvisSiteProbeManager({ onChange: () => {}, now: () => now }),
      snoozeStore: new JarvisSnoozeStore(path.join(root, 'state')),
    });
    const byId = new Map(jarvis.launchpad.map(s => [s.projectId, s]));
    expect(byId.get('due')).toMatchObject({ liveState: 'done', checkpointDue: true, attentionReason: '今日检查点到期' });
    expect(byId.get('plain')?.liveState).toBe('done');
    expect(byId.get('plain')?.checkpointDue).toBeUndefined();
    expect(jarvis.headline).toContain('1 站待发车');
    expect(jarvis.allClear).toBe(false);
  });

  it('launches each site with its own CLI, and starts nothing when any choice is invalid or low on quota', async () => {
    const root = makeTmpDir('shoal-jarvis-pick-');
    const stateDir = path.join(root, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const now = Date.now();
    const projects: Project[] = ['p-1', 'p-2', 'p-3'].map(id => ({ id, name: id, path: createDailyChecklistSite(root, id), createdAt: now }));
    fs.writeFileSync(
      path.join(stateDir, 'cockpit.json'),
      JSON.stringify({
        version: 1,
        timezone: 'Asia/Shanghai',
        playbooks: [
          {
            id: 'launch-daily-cli',
            name: 'daily',
            description: 'daily',
            groupId: 'sites',
            kind: 'cli_session',
            riskLevel: 'write-local',
            agent: 'fake',
            model: 'fake-model',
            allowMobile: true,
            promptTemplate: 'run {{projectName}}',
            paramsSchema: [{ name: 'projectId', label: '项目', type: 'projectId', required: true }],
            quotaGuard: { agent: 'codex', maxUsedPercent: 90 },
          },
        ],
      }),
    );
    const created: Record<string, unknown>[] = [];
    const liveTasks: Task[] = [];
    const liveSessions: SessionInfo[] = [];
    let codexUsed = 95;
    const pool = (label: string, usedPercent: number) => ({
      at: now,
      windows: [{ label: '5h', usedPercent, resetsAt: now + 3_600_000, pool: label, poolLabel: label, primary: true }],
    });
    const ctrl = createCockpitController({
      stateDir,
      getProjects: () => projects,
      getQuotas: () => ({ codex: pool('Codex', codexUsed), agy: pool('Gemini', 99) }),
      getAvailableAgents: () => ['fake', 'agy', 'codex'],
      getActiveSessions: () => [],
      getTasks: () => liveTasks,
      getSessions: () => liveSessions,
      createTask: body => {
        created.push(body);
        const id = String(created.length);
        const task = { id: `t-${id}`, projectId: body.projectId, agent: body.agent, phase: 'active', sessionId: `s-${id}` } as unknown as Task;
        const session = { id: `s-${id}`, taskId: `t-${id}`, agent: body.agent, status: 'working' } as unknown as SessionInfo;
        liveTasks.push(task);
        liveSessions.push(session);
        return { task, session };
      },
      broadcastCockpit: () => {},
      startTimers: false,
    });
    const launch = (input: { projectIds: string[]; agent?: string; agents?: unknown; launchKeys?: unknown; forceOnLowQuota?: boolean; actorId?: string }) =>
      ctrl.launchJarvisSite({ source: 'mobile', actorId: 'mob-1', ...input });
    try {
      expect(() => launch({ projectIds: ['p-1', 'p-2'], agents: { 'p-2': 'nope' } })).toThrow(/nope/);
      expect(() => launch({ projectIds: ['p-1', 'p-2'], agents: { 'p-2': 7 } })).toThrow(/Agent/);
      expect(() => launch({ projectIds: ['p-1'], agents: ['codex'] })).toThrow(/格式/);
      expect(() => launch({ projectIds: ['p-1'], agents: { 'p-1': '' } })).toThrow(/Agent/);
      expect(() => launch({ projectIds: ['p-1'], agents: { 'p-1': 'fake', 'p-2': 'fake' } })).toThrow(/格式/); // not in this launch
      expect(() => launch({ projectIds: ['p-1'], launchKeys: { 'p-1': 'short' } })).toThrow(/发车标识/);
      expect(() => launch({ projectIds: ['p-1'], launchKeys: { 'p-2': 'launch-key-0001' } })).toThrow(/格式/);
      // Every low pool is named at once, and the healthy site waits with the others
      expect(() => launch({ projectIds: ['p-1', 'p-2', 'p-3'], agents: { 'p-2': 'codex', 'p-3': 'agy' } })).toThrow(/Codex.*Gemini/);
      expect(created).toHaveLength(0);

      codexUsed = 10;
      const out = launch({ projectIds: ['p-1', 'p-2', 'p-3'], agent: 'agy', agents: { 'p-1': 'fake', 'p-2': 'codex' }, forceOnLowQuota: true });
      expect(out.results.map(r => [r.projectId, r.agent, r.status])).toEqual([
        ['p-1', 'fake', 'started'],
        ['p-2', 'codex', 'started'],
        ['p-3', 'agy', 'started'], // not listed: the batch default
      ]);
      expect(created.map(b => [b.projectId, b.agent, b.model])).toEqual([
        ['p-1', 'fake', 'fake-model'],
        ['p-2', 'codex', undefined], // the playbook model belongs to another CLI
        ['p-3', 'agy', undefined],
      ]);

      // The response got lost and the sessions finished meanwhile: the same launch key must not open a second one
      const finishAll = () => {
        for (const t of liveTasks) t.phase = 'approved';
        for (const s of liveSessions) s.status = 'exited';
      };
      finishAll();
      const keys = { 'p-1': 'launch-key-0001', 'p-2': 'launch-key-0002' };
      expect(launch({ projectIds: ['p-1'], agent: 'fake', launchKeys: { 'p-1': keys['p-1'] } }).startedCount).toBe(1);
      expect(launch({ projectIds: ['p-1'], agent: 'codex', launchKeys: { 'p-1': keys['p-1'] } }).results[0]).toMatchObject({ agent: 'fake', status: 'already_running' });
      finishAll();
      expect(created).toHaveLength(4);
      codexUsed = 95;
      // Now picked with a low CLI: a site that already started needs no quota
      const retry = launch({ projectIds: ['p-1', 'p-2'], agents: { 'p-1': 'codex', 'p-2': 'fake' }, launchKeys: keys });
      expect(retry.results.map(r => [r.projectId, r.agent, r.status, r.taskId])).toEqual([
        ['p-1', 'fake', 'already_running', 't-4'], // reports the CLI that really ran
        ['p-2', 'fake', 'started', 't-5'],
      ]);
      expect(created).toHaveLength(5);

      // A new launch on purpose, or the same key from another device, still starts
      finishAll();
      expect(launch({ projectIds: ['p-1'], agent: 'fake', launchKeys: { 'p-1': 'launch-key-0003' } }).startedCount).toBe(1);
      finishAll();
      expect(launch({ projectIds: ['p-1'], agent: 'fake', launchKeys: { 'p-1': 'launch-key-0003' }, actorId: 'mob-2' }).startedCount).toBe(1);
      expect(JSON.stringify(ctrl.snapshot())).not.toContain('launch-key-');
    } finally {
      await ctrl.shutdown();
    }
  });

  it('fails closed on mobile launchJarvisSite when launch-daily-cli is absent or is a read-only script, and blocks untrusted probe scripts', async () => {
    const root = makeTmpDir('shoal-jarvis-failclosed-');
    const stateDir = path.join(root, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const untrustedSite = createDailyChecklistSite(root, 'untrusted-repo', undefined, undefined, false);
    const noopScript = path.join(root, 'noop.mjs');
    fs.writeFileSync(noopScript, 'process.stdout.write("{}");');
    fs.writeFileSync(
      path.join(stateDir, 'cockpit.json'),
      JSON.stringify({
        version: 1,
        timezone: 'Asia/Shanghai',
        playbooks: [
          {
            id: 'launch-daily-cli',
            name: '只读同名脚本',
            description: 'read script with same id must NOT authorize cli_session launch on mobile',
            groupId: 'sites',
            kind: 'script',
            riskLevel: 'read',
            lockMode: 'none',
            allowMobile: true,
            command: [process.execPath, noopScript],
            paramsSchema: [],
          },
        ],
      }),
    );

    const ctrl = createCockpitController({
      stateDir,
      getProjects: () => [{ id: 'p-u', name: 'Untrusted', path: untrustedSite, createdAt: Date.now() }],
      getQuotas: () => ({}),
      getAvailableAgents: () => ['fake'],
      getActiveSessions: () => [],
      createTask: () => {
        throw new Error('must not be called');
      },
      broadcastCockpit: () => {},
      startTimers: false,
    });
    try {
      // Same-ID read-only script playbook MUST NOT authorize mobile CLI session launch
      expect(() =>
        ctrl.launchJarvisSite({
          projectIds: ['p-u'],
          agent: 'fake',
          source: 'mobile',
          actorId: 'mob-1',
        }),
      ).toThrow(/未授权|配置异常/);
      // Untrusted repo (not in registry & no growth-state.json) MUST NOT have hasProbeScript=true
      const snap = ctrl.snapshot();
      expect(snap.jarvis?.launchpad[0]?.hasProbeScript).toBe(false);
    } finally {
      await ctrl.shutdown();
    }
  });
});
