import { describe, expect, it } from 'vitest';
import type { Project, SessionInfo, Task } from '../../../shared/protocol.ts';
import { buildMobileHomeHierarchy } from './homeModel.ts';

function proj(id: string, name: string, createdAt = 1000): Project {
  return { id, name, path: `/p/${name}`, createdAt };
}

function task(overrides: Partial<Task> & Pick<Task, 'id' | 'projectId' | 'title'>): Task {
  return {
    prompt: '',
    titleAuto: false,
    color: '#6ea8fe',
    agent: 'claude',
    sessionId: null,
    createdAt: 1000,
    phase: 'active',
    phaseSince: 1000,
    lastActiveAt: 1000,
    ...overrides,
  };
}

function sess(overrides: Partial<SessionInfo> & Pick<SessionInfo, 'id' | 'taskId'>): SessionInfo {
  return {
    agent: 'claude',
    status: 'idle',
    statusSince: 1000,
    startedAt: 1000,
    exitCode: null,
    nativeSessionId: null,
    cols: 120,
    rows: 36,
    ...overrides,
  };
}

describe('mobile/homeModel', () => {
  it('floats active/running projects and active task windows ahead of idle/exited/empty projects', () => {
    const projects = [
      proj('p-empty', '空项目', 1000),
      proj('p-exited', '历史项目', 2000),
      proj('p-idle', '就绪项目', 3000),
      proj('p-work', '运行中项目', 4000),
    ];
    const tasks: Task[] = [
      task({ id: 't-ex', projectId: 'p-exited', title: '已退出旧任务', sessionId: 's-ex', lastActiveAt: 9999 }),
      task({ id: 't-idle', projectId: 'p-idle', title: '就绪窗口', sessionId: 's-idle', lastActiveAt: 8000 }),
      task({ id: 't-work-idle', projectId: 'p-work', title: '较新但空闲', sessionId: 's-wi', lastActiveAt: 9500 }),
      task({ id: 't-work-run', projectId: 'p-work', title: '正在跑的任务', sessionId: 's-wr', lastActiveAt: 5000 }),
    ];
    const sessionsById = new Map<string, SessionInfo>([
      ['s-ex', sess({ id: 's-ex', taskId: 't-ex', status: 'exited' })],
      ['s-idle', sess({ id: 's-idle', taskId: 't-idle', status: 'idle' })],
      ['s-wi', sess({ id: 's-wi', taskId: 't-work-idle', status: 'idle' })],
      ['s-wr', sess({ id: 's-wr', taskId: 't-work-run', status: 'working' })],
    ]);

    const h = buildMobileHomeHierarchy(projects, tasks, sessionsById);
    expect(h.sections.map((s) => s.project.id)).toEqual(['p-work', 'p-idle', 'p-exited', 'p-empty']);
    // Inside p-work, actively working task precedes newer idle task!
    expect(h.sections[0].families.map((f) => f.parent.id)).toEqual(['t-work-run', 't-work-idle']);
    expect(h.counts.active).toBe(3);
  });

  it('nests active and closed delegated subtasks under their parent main task and elevates parents with running kids', () => {
    const projects = [proj('p1', 'shoal')];
    const tasks: Task[] = [
      task({ id: 'main-idle', projectId: 'p1', title: '普通空闲主任务', sessionId: 's-mi', lastActiveAt: 9000 }),
      task({ id: 'main-parent', projectId: 'p1', title: '协调主任务', phase: 'review', sessionId: 's-mp', lastActiveAt: 4000 }),
      task({
        id: 'kid-run',
        projectId: 'p1',
        title: '委派：Codex 后端实现',
        agent: 'codex',
        sessionId: 's-kr',
        lastActiveAt: 6000,
        delegation: { parentTaskId: 'main-parent', brief: '写接口', round: 1, createdAt: 2000 },
      }),
      task({
        id: 'kid-need',
        projectId: 'p1',
        title: '委派：Claude 评审',
        agent: 'claude',
        sessionId: 's-kn',
        lastActiveAt: 5000,
        delegation: { parentTaskId: 'main-parent', brief: '审查安全', round: 1, createdAt: 3000, mode: 'review' },
      }),
      task({
        id: 'kid-closed',
        projectId: 'p1',
        title: '委派：已完成子任务',
        phase: 'archived',
        sessionId: 's-kc',
        delegation: { parentTaskId: 'main-parent', brief: '旧工作', round: 1, createdAt: 1000, outcome: 'accepted', settledAt: 3500 },
      }),
      task({ id: 'standalone-arch', projectId: 'p1', title: '独立已归档任务', phase: 'archived', phaseSince: 2500 }),
    ];
    const sessionsById = new Map<string, SessionInfo>([
      ['s-mi', sess({ id: 's-mi', taskId: 'main-idle', status: 'idle' })],
      ['s-mp', sess({ id: 's-mp', taskId: 'main-parent', status: 'idle' })],
      ['s-kr', sess({ id: 's-kr', taskId: 'kid-run', agent: 'codex', status: 'working' })],
      ['s-kn', sess({ id: 's-kn', taskId: 'kid-need', agent: 'claude', status: 'needs_you', blocked: 'permission' })],
      ['s-kc', sess({ id: 's-kc', taskId: 'kid-closed', status: 'exited' })],
    ]);

    const h = buildMobileHomeHierarchy(projects, tasks, sessionsById);
    const fams = h.sections[0].families;
    // main-parent inherits priority 0 from kid-need, ranking ahead of newer main-idle
    expect(fams.map((f) => f.parent.id)).toEqual(['main-parent', 'main-idle']);
    // Active kids are nested under main-parent, with needs_you first, then working
    expect(fams[0].activeKids.map((k) => k.id)).toEqual(['kid-need', 'kid-run']);
    // Closed kid stays nested under parent, NOT in standalone archivedTasks
    expect(fams[0].closedKids.map((k) => k.id)).toEqual(['kid-closed']);
    expect(h.archivedTasks.map((t) => t.id)).toEqual(['standalone-arch']);
  });
});
