import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createCockpitController,
  projectCockpitSnapshotForMobile,
  projectJarvisSiteLaunchForMobile,
} from './cockpit.ts';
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
  it('discovers daily-checklist sites, folds passive green sites, promotes ALERT to L1, supports snooze/unsnooze, enforces mutex + concurrency cap & redacts mobile', async () => {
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

    // 6) One-click batch launch: concurrency cap (max 3) + single-target mutex (already_running)
    const batch1 = ctrl.launchJarvisSite({
      projectIds: ['p-alert', 'p-w1', 'p-w2', 'p-w3'],
      agent: 'fake',
      maxConcurrency: 3,
      source: 'desktop',
      actorId: 'desktop',
    });
    expect(batch1.startedCount).toBe(3);
    expect(batch1.queuedLimitCount).toBe(1);
    expect(tasks[0].title).toContain('每日巡检 · ');
    expect(tasks[0].prompt).toContain('INTRO-LINE');
    expect(tasks[0].prompt).toContain('RULES-LINE');
    expect(batch1.results.find(r => r.projectId === 'p-w3')?.status).toBe('queued_limit');

    const relaunch = ctrl.launchJarvisSite({
      projectIds: ['p-alert'],
      agent: 'fake',
      maxConcurrency: 3,
      source: 'desktop',
      actorId: 'desktop',
    });
    expect(relaunch.startedCount).toBe(0);
    expect(relaunch.alreadyRunningCount).toBe(1);
    expect(relaunch.results[0].sessionId).toBeTruthy();

    // 6b) review + idle live session STILL blocks same-site relaunch, while releasing concurrency slot for other sites!
    const alertTask = tasks.find(t => t.projectId === 'p-alert')!;
    const alertSess = sessions.find(s => s.taskId === alertTask.id)!;
    alertTask.phase = 'review';
    alertSess.status = 'idle';
    const dupReviewIdle = ctrl.launchJarvisSite({
      projectIds: ['p-alert'],
      agent: 'fake',
      maxConcurrency: 3,
      source: 'desktop',
      actorId: 'desktop',
    });
    expect(dupReviewIdle.startedCount).toBe(0);
    expect(dupReviewIdle.alreadyRunningCount).toBe(1);

    // Meanwhile p-w3 CAN launch because review+idle no longer occupies the 3-slot active working concurrency budget
    alertSess.status = 'exited';
    const nextBatch = ctrl.launchJarvisSite({
      projectIds: ['p-w3'],
      agent: 'fake',
      maxConcurrency: 3,
      source: 'desktop',
      actorId: 'desktop',
    });
    expect(nextBatch.startedCount).toBe(1);
    expect(nextBatch.queuedLimitCount).toBe(0);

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
      queuedLimitCount: 0,
      failedCount: 1,
      maxConcurrency: 3,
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
