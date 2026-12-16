import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ButlerBriefingManager,
  ButlerSignalCollector,
  ButlerTodoStore,
  buildCompactFactPack,
  buildDeterministicBriefing,
  captureButlerIdea,
} from './cockpitButler.ts';
import { loadCockpitConfig } from './cockpitConfig.ts';

const tmpDirs: string[] = [];
function mkTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-butler-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('cockpitButler', () => {
  it('persists personal todos, snoozes to next day, and auto-wakes when date arrives', () => {
    const dir = mkTmp();
    const store = new ButlerTodoStore(dir);
    const t1 = store.add({ title: '检查 DemoSite 增长日志', priority: 'high', projectId: 'p1' });
    const t2 = store.add({ title: '整理外链人工队列', priority: 'normal' });

    expect(store.list('2026-12-15').map((x) => x.id)).toEqual([t1.id, t2.id]);

    store.update(t1.id, { status: 'snoozed' }, '2026-12-15');
    const afterSnooze = store.list('2026-12-15');
    expect(afterSnooze.find((x) => x.id === t1.id)?.status).toBe('snoozed');
    expect(afterSnooze.find((x) => x.id === t1.id)?.snoozeUntilDate).toBe('2026-12-16');

    // Reload from disk on next day -> auto-wakes back to open
    const store2 = new ButlerTodoStore(dir);
    const nextDay = store2.list('2026-12-16');
    expect(nextDay.find((x) => x.id === t1.id)?.status).toBe('open');
    expect(store2.remove(t2.id)).toBe(true);
    expect(store2.list('2026-12-16').map((x) => x.id)).toEqual([t1.id]);
  });

  it('collects project signals via .shoal/status.json -> tasks.json -> git/shoal fallback chain', () => {
    const dir = mkTmp();
    const projA = path.join(dir, 'proj-a');
    const projB = path.join(dir, 'proj-b');
    fs.mkdirSync(path.join(projA, '.shoal'), { recursive: true });
    fs.mkdirSync(projB, { recursive: true });

    fs.writeFileSync(
      path.join(projA, '.shoal', 'status.json'),
      JSON.stringify({ stage: 'growth', summary: 'v2 已上线', nextStep: '跑 T+14 复盘', blocker: '等待 OAuth 续期' }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(projB, 'tasks.json'),
      JSON.stringify([{ title: '修首页排版', status: 'open' }, { title: '写单测', status: 'done' }]),
      'utf8',
    );

    const collector = new ButlerSignalCollector();
    const now = Date.now();
    const sigs = collector.collectSnapshot({
      projects: [
        { id: 'pa', name: 'Proj A', path: projA, createdAt: 1 },
        { id: 'pb', name: 'Proj B', path: projB, createdAt: 1 },
      ],
      tasks: [],
      sessions: [],
      gitMap: { pa: { branch: 'main', detached: false, dirty: 3 }, pb: null },
      projectLinks: {},
      now,
    });

    expect(sigs.pa.source).toBe('status_file');
    expect(sigs.pa.nextStep).toBe('跑 T+14 复盘');
    expect(sigs.pa.blocker).toBe('等待 OAuth 续期');
    expect(sigs.pa.dirtyCount).toBe(3);
    expect(sigs.pa.activeScore).toBeGreaterThan(sigs.pb.activeScore);

    expect(sigs.pb.source).toBe('tasks_file');
    expect(sigs.pb.nextStep).toBe('修首页排版');
  });

  it('builds a <=8KB compact fact pack, deterministic briefing, and local idea capture safely', async () => {
    const dir = mkTmp();
    const cfg = loadCockpitConfig(dir);
    const now = Date.parse('2026-12-15T09:10:00+08:00');
    const ctx = {
      now,
      config: cfg,
      projects: [{ id: 'p1', name: 'Alpha', path: dir, createdAt: 1 }],
      tasks: [
        {
          id: 't1', projectId: 'p1', title: '修复移动端排版与审批校验', titleAuto: false, prompt: 'fix',
          color: '#8baeda', agent: 'codex' as const, sessionId: null, createdAt: now - 36 * 3_600_000,
          phase: 'review' as const, phaseSince: now - 30 * 3_600_000, lastActiveAt: now - 30 * 3_600_000,
        },
      ],
      sessions: [],
      cards: [
        { id: 'c1', taskId: 't1', sessionId: 's1', kind: 'result' as const, body: '已完成审批卡修复并通过 12 项单测', createdAt: now - 30 * 3_600_000 },
      ],
      activity: {},
      projectLinks: {},
      projectSignals: {
        p1: {
          projectId: 'p1', source: 'git' as const, dirtyCount: 6, lastCommitSubject: 'wip: ui',
          activeTaskCount: 0, needsAttentionCount: 1, updatedAt: now, activeScore: 140,
        },
      },
      connectorCards: [],
      pendingApprovals: [],
      schedules: [],
      playbooks: [],
      quotaPools: [],
      todos: [],
    };

    const pack = buildCompactFactPack(ctx);
    expect(pack.bytes).toBeLessThanOrEqual(8192);
    expect(pack.json).toContain('修复移动端排版与审批校验');

    const brief = buildDeterministicBriefing(ctx);
    expect(brief.mode).toBe('deterministic');
    expect(brief.greeting).toBe('早上好');
    expect(brief.headline).toContain('1 项拍板事项');
    // Non-regurgitative: deterministic briefing no longer duplicates dirty repo / quota lists as suggestions
    expect(brief.priorities).toEqual([]);
    expect(brief.suggestions).toEqual([]);

    const ideaRes = await captureButlerIdea({ stateDir: dir, text: '把管家首页改成沉静幕僚台', actor: 'desktop', config: cfg });
    expect(ideaRes.ok).toBe(true);
    expect(ideaRes.storedExternally).toBe(false);
    const saved = fs.readFileSync(path.join(dir, 'cockpit', 'ideas.jsonl'), 'utf8');
    expect(saved).toContain('把管家首页改成沉静幕僚台');
  });

  it('links todos to runs/tasks, auto-closes on completion, and respects manualOverrideAt when user reopens', () => {
    const dir = mkTmp();
    const store = new ButlerTodoStore(dir);
    const todo = store.add({ title: '推进站点复盘', groupId: 'growth', projectId: 'p1', playbookId: 'review-pb' });
    expect(todo.groupId).toBe('growth');

    const linked = store.linkExecution(todo.id, { runId: 'run_1', taskId: 'task_1', sessionId: 'sess_1', actionKey: 'review-pb::p1' });
    expect(linked?.links?.taskId).toBe('task_1');

    const tDone = Date.now() - 5000;
    const changed1 = store.autoCloseByLinks({
      approvedTaskEvents: new Map([['task_1', tDone]]),
      succeededScriptRunEvents: new Map(),
      now: Date.now(),
    });
    expect(changed1).toBe(true);
    const afterAuto = store.list('2026-12-16').find(x => x.id === todo.id)!;
    expect(afterAuto.status).toBe('done');
    expect(afterAuto.closedBy).toBe('auto');

    // User manually reopens -> sets manualOverrideAt > tDone -> subsequent autoClose must NOT re-close!
    const reopened = store.update(todo.id, { status: 'open' }, '2026-12-16');
    expect(reopened.status).toBe('open');
    expect(reopened.manualOverrideAt).toBeGreaterThanOrEqual(tDone);

    const changed2 = store.autoCloseByLinks({
      approvedTaskEvents: new Map([['task_1', tDone]]),
      succeededScriptRunEvents: new Map(),
      now: Date.now(),
    });
    expect(changed2).toBe(false);
    expect(store.list('2026-12-16').find(x => x.id === todo.id)?.status).toBe('open');
  });

  it('rejects headless agy in assistant.briefingAgent config and falls back to claude', () => {
    const dir = mkTmp();
    fs.writeFileSync(
      path.join(dir, 'cockpit.json'),
      JSON.stringify({ version: 1, assistant: { name: '小虾管家', briefingAgent: 'agy' } }),
      'utf8',
    );
    const cfg = loadCockpitConfig(dir);
    expect(cfg.assistant.name).toBe('小虾管家');
    expect(cfg.assistant.briefingAgent).toBe('claude');
    expect(cfg.warnings.some((w) => w.includes('严禁无头 agy'))).toBe(true);
  });

  it('hard-caps fact pack at <= 8192 UTF-8 bytes even with huge Chinese payloads, recovers corrupt brief cache, and never drops open todos at 200 cap', () => {
    const dir = mkTmp();
    const cfg = loadCockpitConfig(dir);
    expect(cfg.assistant.briefingAiEnabled).toBe(false); // unconfigured defaults to false

    const now = new Date('2026-12-15T09:00:00+08:00').getTime();
    const longZh = '中文超长测试内容用于验证事实包严格不超过八千字节边界'.repeat(10);
    const bigProjects = Array.from({ length: 8 }, (_, i) => ({ id: `p${i}`, name: `项目-${i}-${longZh.slice(0, 20)}`, path: `/repo/${i}`, createdAt: 1 }));
    const bigSignals: Record<string, import('../shared/protocol.ts').ButlerProjectSignal> = {};
    for (const p of bigProjects) {
      bigSignals[p.id] = {
        projectId: p.id,
        source: 'status_file',
        stage: longZh.slice(0, 48),
        nextStep: longZh.slice(0, 200),
        blocker: longZh.slice(0, 200),
        lastCommitSubject: longZh.slice(0, 64),
        dirtyCount: 5,
        activeTaskCount: 1,
        needsAttentionCount: 1,
        updatedAt: now,
        activeScore: 150,
      };
    }
    const ctx = {
      now,
      config: { ...cfg, timezone: 'Asia/Shanghai' },
      projects: bigProjects,
      tasks: [],
      sessions: [],
      cards: [],
      activity: {},
      projectLinks: {},
      projectSignals: bigSignals,
      connectorCards: Array.from({ length: 6 }, (_, i) => ({
        id: `c${i}`,
        title: `连接器${i}-${longZh.slice(0, 40)}`,
        summary: longZh.slice(0, 140),
        severity: 'warn' as const,
        sourceKind: 'connector' as const,
        sourceId: `c${i}`,
        sourceName: `连接器${i}`,
        groupId: 'g1',
        metrics: Array.from({ length: 5 }, (_, m) => ({ label: `指标${m}`, value: '999' })),
        items: Array.from({ length: 5 }, (_, it) => ({ title: `明细${it}-${longZh.slice(0, 30)}` })),
      })),
      pendingApprovals: [],
      schedules: Array.from({ length: 30 }, (_, i) => ({
        id: `s${i}`,
        name: `定时计划-${i}-${longZh.slice(0, 40)}`,
        cron: '0 9 * * *',
        playbookId: 'pb1',
        playbookName: 'PB1',
        groupId: 'g1',
        misfirePolicy: 'skip' as const,
        graceWindowSec: 300,
        enabled: true,
        missed: { scheduleId: `s${i}`, missedCount: 3, latestSlotKey: '2026-12-15T09:00', latestSlotAt: now, detectedAt: now, reason: 'misfire' as const },
      })),
      playbooks: [],
      quotaPools: [],
      todos: Array.from({ length: 10 }, (_, i) => ({
        id: `t${i}`,
        title: `待办-${i}-${longZh.slice(0, 75)}`,
        priority: 'high' as const,
        status: 'open' as const,
        source: 'manual' as const,
        createdAt: now,
        updatedAt: now,
      })),
    };

    const pack = buildCompactFactPack(ctx);
    expect(pack.bytes).toBeLessThanOrEqual(8192);
    expect(() => JSON.parse(pack.json)).not.toThrow();

    // Corrupt cached brief missing `suggestions` must NEVER crash getCurrent()
    const briefsDir = path.join(dir, 'cockpit', 'briefs');
    fs.mkdirSync(briefsDir, { recursive: true });
    fs.writeFileSync(
      path.join(briefsDir, '2026-12-15.json'),
      JSON.stringify({ date: '2026-12-15', mode: 'ai', headline: 'broken', paragraphs: ['hi'] }),
      'utf8',
    );
    const mgr = new ButlerBriefingManager(dir);
    const recovered = mgr.getCurrent(ctx);
    expect(recovered.mode).toBe('deterministic');
    expect(Array.isArray(recovered.suggestions)).toBe(true);

    // Corrupt cached brief with nested invalid type (numeric priority.reason) must NEVER pass validation
    fs.writeFileSync(
      path.join(briefsDir, '2026-12-15.json'),
      JSON.stringify({
        date: '2026-12-15',
        mode: 'ai',
        greeting: '早上好',
        headline: 'broken-nested',
        paragraphs: ['hi'],
        priorities: [{ id: 'p1', title: 't', reason: 12345 }],
        suggestions: [],
      }),
      'utf8',
    );
    const mgr2 = new ButlerBriefingManager(dir);
    expect(mgr2.getCurrent(ctx).mode).toBe('deterministic');

    // TodoStore 200 cap: rejects new open todo when 199 open + 1 snoozed; only evicts done/dismissed
    const store = new ButlerTodoStore(dir);
    let firstId = '';
    for (let i = 0; i < 200; i++) {
      const added = store.add({ title: `Open Todo ${i}` });
      if (i === 0) firstId = added.id;
    }
    store.update(firstId, { status: 'snoozed', snoozeUntilDate: '2026-12-16' }, '2026-12-15');
    expect(() => store.add({ title: '201st Open Todo' })).toThrow(/上限/);
    store.update(firstId, { status: 'done' }, '2026-12-15');
    const added201 = store.add({ title: '201st Open Todo' });
    expect(added201.title).toBe('201st Open Todo');
  });
});
