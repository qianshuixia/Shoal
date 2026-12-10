import { describe, expect, it } from 'vitest';
import type { Card, Project, SessionInfo, Task, TaskSearchServerHit } from '../../shared/protocol.ts';
import { resolveCopyableSessionId } from '../../shared/protocol.ts';
import { parseSearchQuery, searchTasks, splitHighlightSegments } from '../../shared/taskSearch.ts';
import { formatSessionIdCopyNotice, redactSessionIdNotice } from './util.ts';

function makeProject(id: string, name: string, path = `/repo/${name}`): Project {
  return { id, name, path, createdAt: 1000 };
}

function makeTask(overrides: Partial<Task> & Pick<Task, 'id' | 'projectId' | 'title'>): Task {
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

function makeSession(overrides: Partial<SessionInfo> & Pick<SessionInfo, 'id' | 'taskId'>): SessionInfo {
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

describe('shared/taskSearch', () => {
  const projects = [
    makeProject('p1', 'agent-workbench', 'G:/Workspace/agent-workbench'),
    makeProject('p2', 'sprite-canvas', 'G:/Workspace/sprite-canvas'),
  ];

  it('matches across prompt, lastPrompt, cards, delegation brief, agent/model, and short task id', () => {
    const tasks: Task[] = [
      makeTask({
        id: 'a1b2c3d4-0000-0000-0000-000000000001',
        projectId: 'p1',
        title: '新任务 1',
        prompt: '排查 Cloudflare Turnstile 验证超时问题',
        lastPrompt: '把 retry 退避改成指数退避',
        agent: 'codex',
        model: 'gpt-5.4-codex',
        sessionId: 's1',
      }),
      makeTask({
        id: 'b2c3d4e5-0000-0000-0000-000000000002',
        projectId: 'p2',
        title: '委派：审查移动端布局',
        agent: 'agy',
        sessionId: 's2',
        delegation: {
          parentTaskId: 'a1b2c3d4-0000-0000-0000-000000000001',
          brief: '核查 WebGL 贴图释放与 OOM',
          round: 1,
          createdAt: 2000,
          mode: 'review',
        },
      }),
      makeTask({
        id: 'room-bot-1',
        projectId: 'p1',
        title: 'Cloudflare 群聊机器人',
        roomId: 'room-1',
        sessionId: 's3',
      }),
    ];
    const sessionsById = new Map<string, SessionInfo>([
      ['s1', makeSession({ id: 's1', taskId: tasks[0].id, agent: 'codex', status: 'working' })],
      ['s2', makeSession({ id: 's2', taskId: tasks[1].id, agent: 'agy', status: 'idle' })],
      ['s3', makeSession({ id: 's3', taskId: tasks[2].id, agent: 'claude', status: 'idle' })],
    ]);
    const cards: Card[] = [
      {
        id: 'c1',
        taskId: tasks[0].id,
        sessionId: 's1',
        kind: 'result',
        body: '已定位 Stripe webhook 验签失败根因并修复',
        createdAt: 3000,
      },
    ];

    const cf = searchTasks({ tasks, projects, sessionsById, cards, query: 'cloudflare' });
    expect(cf.results.map((r) => r.task.id)).toEqual([tasks[0].id]);
    expect(cf.results[0].matchSource).toBe('prompt');
    expect(cf.results[0].snippet).toContain('Turnstile');

    expect(searchTasks({ tasks, projects, sessionsById, cards, query: '指数退避' }).results[0]?.task.id).toBe(tasks[0].id);

    const cardRes = searchTasks({ tasks, projects, sessionsById, cards, query: 'stripe 验签' });
    expect(cardRes.results).toHaveLength(1);
    expect(cardRes.results[0].matchSource).toBe('card');

    const briefRes = searchTasks({ tasks, projects, sessionsById, cards, query: '评审 webgl' });
    expect(briefRes.results.map((r) => r.task.id)).toEqual([tasks[1].id]);

    expect(searchTasks({ tasks, projects, sessionsById, cards, query: 'a1b2c3d4' }).results[0]?.task.id).toBe(tasks[0].id);
    expect(searchTasks({ tasks, projects, sessionsById, cards, query: 'agent-workbench turnstile' }).results[0]?.task.id).toBe(tasks[0].id);
    expect(searchTasks({ tasks, projects, sessionsById, cards, query: 'agentworkbench' }).results[0]?.task.id).toBe(tasks[0].id);
  });

  it('matches Chinese abbreviated phrases and ASCII initials without noisy false positives', () => {
    const tasks: Task[] = [
      makeTask({ id: 't1', projectId: 'p1', title: '优化手机端任务搜索与列表层级', sessionId: 's1' }),
      makeTask({ id: 't2', projectId: 'p1', title: 'TaskSearch 性能排查', sessionId: 's2' }),
      makeTask({ id: 't3', projectId: 'p2', title: 'beta-other', sessionId: 's3' }),
    ];
    const sessionsById = new Map<string, SessionInfo>([
      ['s1', makeSession({ id: 's1', taskId: 't1', status: 'idle' })],
      ['s2', makeSession({ id: 's2', taskId: 't2', status: 'idle' })],
      ['s3', makeSession({ id: 's3', taskId: 't3', status: 'idle' })],
    ]);

    const zh = searchTasks({ tasks, projects, sessionsById, query: '手机搜索' });
    expect(zh.results.map((r) => r.task.id)).toEqual(['t1']);
    const segs = splitHighlightSegments(zh.results[0].displayTitle, zh.results[0].titleRanges);
    expect(segs.filter((s) => s.hit).map((s) => s.text).join('')).toBe('手机搜索');

    const init = searchTasks({ tasks, projects, sessionsById, query: 'ts' });
    expect(init.results.map((r) => r.task.id)).toEqual(['t2']);

    expect(searchTasks({ tasks, projects, sessionsById, query: 'no-such-task-anywhere' }).results).toHaveLength(0);
  });

  it('ranks exact title matches in archived tasks above weak matches in running tasks and integrates server transcript hits', () => {
    const tasks: Task[] = [
      makeTask({ id: 't-run', projectId: 'p1', title: '日常巡检', prompt: '附带检查一下登录接口', sessionId: 's-run', lastActiveAt: 9000 }),
      makeTask({ id: 't-arch', projectId: 'p1', title: '登录', phase: 'archived', sessionId: 's-arch', lastActiveAt: 1000 }),
      makeTask({ id: 't-hist', projectId: 'p2', title: '旧会话', phase: 'archived', sessionId: 's-hist', lastActiveAt: 2000 }),
    ];
    const sessionsById = new Map<string, SessionInfo>([
      ['s-run', makeSession({ id: 's-run', taskId: 't-run', status: 'working' })],
      ['s-arch', makeSession({ id: 's-arch', taskId: 't-arch', status: 'exited' })],
      ['s-hist', makeSession({ id: 's-hist', taskId: 't-hist', status: 'exited' })],
    ]);

    const exact = searchTasks({ tasks, projects, sessionsById, query: '登录' });
    expect(exact.results[0]?.task.id).toBe('t-arch');
    expect(exact.counts).toEqual({ all: 2, active: 1, archived: 1 });

    const serverHits = new Map<string, TaskSearchServerHit>([
      ['t-hist', { taskId: 't-hist', source: 'transcript', snippet: '我们在第 8 轮讨论了 WebSocket 心跳重连策略' }],
    ]);
    const tx = searchTasks({ tasks, projects, sessionsById, query: '心跳重连', serverHits });
    expect(tx.results.map((r) => r.task.id)).toEqual(['t-hist']);
    expect(tx.results[0].matchSource).toBe('transcript');
    expect(tx.results[0].snippet).toContain('心跳重连');
  });

  it('keeps multi-word exact title matches ahead of multi-word server transcript hits and normalizes combining accents', () => {
    const tasks: Task[] = [
      makeTask({ id: 't-exact', projectId: 'p1', title: 'alpha beta gamma delta', sessionId: 's-exact', phase: 'archived' }),
      makeTask({ id: 't-tx', projectId: 'p1', title: '无关标题', sessionId: 's-tx', lastActiveAt: 9999 }),
      makeTask({ id: 't-nfd', projectId: 'p2', title: 'cafe\u0301 菜单样式', sessionId: 's-nfd' }),
    ];
    const sessionsById = new Map<string, SessionInfo>([
      ['s-exact', makeSession({ id: 's-exact', taskId: 't-exact', status: 'exited' })],
      ['s-tx', makeSession({ id: 's-tx', taskId: 't-tx', status: 'working' })],
      ['s-nfd', makeSession({ id: 's-nfd', taskId: 't-nfd', status: 'idle' })],
    ]);
    const serverHits = new Map<string, TaskSearchServerHit>([
      ['t-tx', { taskId: 't-tx', source: 'transcript', snippet: 'alpha beta gamma delta appeared in history' }],
    ]);

    // 4-word exact title match must beat 4-word transcript hit (even when exact task is archived and tx task is working).
    const multi = searchTasks({ tasks, projects, sessionsById, query: 'alpha beta gamma delta', serverHits });
    expect(multi.results.map((r) => r.task.id)).toEqual(['t-exact', 't-tx']);
    expect(multi.results[0].score).toBeGreaterThan(multi.results[1].score);

    // NFC query matches NFD combining accent title and preserves full base+combining highlight segment.
    const accent = searchTasks({ tasks, projects, sessionsById, query: 'café' });
    expect(accent.results.map((r) => r.task.id)).toEqual(['t-nfd']);
    const segs = splitHighlightSegments(accent.results[0].displayTitle, accent.results[0].titleRanges);
    expect(segs.filter((s) => s.hit).map((s) => s.text).join('')).toBe('cafe\u0301');
  });

  it('matches nativeSessionId with snippet, parses project:/agent:/is: directives safely, filters by kind/project, and toggles recent sort', () => {
    const tasks: Task[] = [
      makeTask({ id: 't-old-exact', projectId: 'p1', title: '登录', agent: 'claude', sessionId: 's1', lastActiveAt: 1000 }),
      makeTask({ id: 't-new-sub', projectId: 'p1', title: '排查登录回调问题', agent: 'codex', sessionId: 's2', lastActiveAt: 9000 }),
      makeTask({
        id: 't-deleg',
        projectId: 'p2',
        title: '审查登录模块',
        agent: 'agy',
        sessionId: 's3',
        lastActiveAt: 8000,
        phase: 'archived',
        delegation: { parentTaskId: 't-new-sub', brief: 'gameId:300002 检查登录态', round: 1, createdAt: 7000, mode: 'review' },
      }),
    ];
    const sessionsById = new Map<string, SessionInfo>([
      ['s1', makeSession({ id: 's1', taskId: 't-old-exact', agent: 'claude', nativeSessionId: 'ec845184-1ee7-4a3f-8876-f4b73867a38b', status: 'idle' })],
      ['s2', makeSession({ id: 's2', taskId: 't-new-sub', agent: 'codex', nativeSessionId: '01a25982-844b-70e1-be73-2767b50cf23d', status: 'idle' })],
      ['s3', makeSession({ id: 's3', taskId: 't-deleg', agent: 'agy', nativeSessionId: null, status: 'exited' })],
    ]);

    // 1. Native session ID matching shows 'id' source and highlighted snippet
    const byNative = searchTasks({ tasks, projects, sessionsById, query: 'ec845184-1ee7' });
    expect(byNative.results.map((r) => r.task.id)).toEqual(['t-old-exact']);
    expect(byNative.results[0].matchSource).toBe('id');
    expect(byNative.results[0].snippet).toContain('ec845184-1ee7');

    // 2. Structured directives: project: + agent: + is:archived + non-directive colon tokens (gameId:300002),
    //    plus Windows drive paths (A:\..., P:\...) and unknown `is:` values stay normal search terms.
    expect(parseSearchQuery('project:sprite is:sub gameId:300002')).toMatchObject({
      projectFilters: ['sprite'],
      kindOverride: 'delegated',
      terms: ['gameid:300002'],
    });
    expect(parseSearchQuery('A:\\Repo\\demo P:\\work\\foo is:ready')).toMatchObject({
      projectFilters: [],
      agentFilters: [],
      terms: ['a:\\repo\\demo', 'p:\\work\\foo', 'is:ready'],
    });
    const dirRes = searchTasks({ tasks, projects, sessionsById, query: 'project:sprite is:sub gameId:300002' });
    expect(dirRes.results.map((r) => r.task.id)).toEqual(['t-deleg']);

    // 3. Explicit projectId / agent / kind filters
    expect(searchTasks({ tasks, projects, sessionsById, query: '', projectId: 'p1', agent: 'codex' }).results.map((r) => r.task.id)).toEqual(['t-new-sub']);
    expect(searchTasks({ tasks, projects, sessionsById, query: '登录', kind: 'main' }).results.map((r) => r.task.id)).toEqual(['t-old-exact', 't-new-sub']);

    // 4. Sort mode: relevance puts exact title first; recent puts newest lastActiveAt first
    const rel = searchTasks({ tasks, projects, sessionsById, query: '登录', kind: 'main', sort: 'relevance' });
    expect(rel.results.map((r) => r.task.id)).toEqual(['t-old-exact', 't-new-sub']);
    const rec = searchTasks({ tasks, projects, sessionsById, query: '登录', kind: 'main', sort: 'recent' });
    expect(rec.results.map((r) => r.task.id)).toEqual(['t-new-sub', 't-old-exact']);
    expect(rec.totalScoped).toBe(2);

    // 5. Copyable session ID resolution prefers nativeSessionId and falls back to shoal session.id
    expect(resolveCopyableSessionId(sessionsById.get('s1'))).toEqual({
      id: 'ec845184-1ee7-4a3f-8876-f4b73867a38b',
      kind: 'native',
      nativeId: 'ec845184-1ee7-4a3f-8876-f4b73867a38b',
      shoalId: 's1',
    });
    expect(resolveCopyableSessionId(sessionsById.get('s3'))).toEqual({
      id: 's3',
      kind: 'shoal',
      nativeId: null,
      shoalId: 's3',
    });
    expect(resolveCopyableSessionId(undefined, null)).toBeNull();
    expect(formatSessionIdCopyNotice(resolveCopyableSessionId(sessionsById.get('s1'))!, true, true)).toBe('已复制会话 ID');
    expect(redactSessionIdNotice('已复制会话 ID（ec845184）')).toBe('已复制会话 ID');
    expect(redactSessionIdNotice('已复制 Shoal 内部 ID（5afa53b6）')).toBe('已复制 Shoal 内部 ID');
    expect(redactSessionIdNotice('暂无原生会话 ID，已复制 Shoal ID（1cf905e0）')).toBe('暂无原生会话 ID，已复制 Shoal ID');
  });
});
