import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pty from 'node-pty';
import { describe, expect, it, vi } from 'vitest';
import type {
  AgentKind,
  BotRole,
  Project,
  QuotaInfo,
  ServerMsg,
  SessionContext,
  SessionInfo,
  SessionStreamState,
  Task,
  TaskUsageDetail,
} from '../shared/protocol.ts';
import { buildLaunch } from './agents.ts';
import { createCollabManager } from './collab.ts';
import {
  buildDeterministicCheckpointSummary,
  createRoomManager,
  isStrictReadOnly,
  needsRepoWriteLock,
  parseBotHandoffs,
  parseRoomMentions,
  ROOM_INBOX_SPILLOVER_BYTES,
} from './rooms.ts';
import { createFileStore } from './store.ts';
import { filterAndSanitizeMobileServerMsg, sanitizeSnapshotForMobile } from './mobile.ts';
import { SessionManager } from './sessions.ts';
import type { EnqueueOptions, SpawnOptions } from './sessions.ts';

function makeHarness(opts?: { availableAgents?: AgentKind[] }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-rooms-test-'));
  const stateDir = path.join(dir, 'state');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });

  const store = createFileStore(path.join(stateDir, 'state.json'));
  const project: Project = { id: 'p1', name: 'DemoRepo', path: repoDir, createdAt: Date.now() };
  store.addProject(project);

  const liveSessions = new Map<string, SessionInfo>();
  const spawned: Array<{ id: string; opts: SpawnOptions }> = [];
  const enqueued: Array<{ id: string; text: string; opts?: EnqueueOptions }> = [];
  const rawInputs: Array<{ id: string; data: string }> = [];
  const clearedInterrupts: string[] = [];
  const killed: string[] = [];
  const broadcasts: ServerMsg[] = [];
  const contexts: Record<string, SessionContext> = {};
  const quotas: Partial<Record<AgentKind, QuotaInfo>> = {};
  const usageDetails = new Map<string, TaskUsageDetail>();
  let seqId = 1;

  const mockSessions = {
    list: () => [...liveSessions.values()],
    spawn: (o: SpawnOptions): SessionInfo => {
      const id = `sess-${seqId++}`;
      const info: SessionInfo = {
        id,
        taskId: o.taskId,
        agent: o.agent,
        nativeSessionId: `native-${id}`,
        resumable: true,
        permissionMode: o.permissionMode ?? 'full',
        status: 'working',
        statusSince: Date.now(),
        startedAt: Date.now(),
        exitCode: null,
        cols: 120,
        rows: 36,
      };
      liveSessions.set(id, info);
      spawned.push({ id, opts: o });
      return info;
    },
    enqueue: (id: string, text: string, o?: EnqueueOptions): boolean => {
      const s = liveSessions.get(id);
      if (!s || s.status === 'exited') return false;
      enqueued.push({ id, text, opts: o });
      s.status = 'working';
      o?.onDelivered?.();
      return true;
    },
    input: (id: string, d: string) => { rawInputs.push({ id, data: d }); },
    clearInterrupt: (id: string) => { clearedInterrupts.push(id); },
    dropQueued: () => {},
    kill: (id: string) => {
      killed.push(id);
      const s = liveSessions.get(id);
      if (s) s.status = 'exited';
    },
    remove: async (id: string) => {
      killed.push(id);
      liveSessions.delete(id);
    },
    getPendingInputs: () => [],
  } as unknown as SessionManager;

  const avail = opts?.availableAgents ?? ['claude', 'codex', 'agy', 'fake'];

  const createMgr = () => createRoomManager({
    stateDir,
    store,
    sessions: mockSessions,
    availableAgents: () => avail,
    broadcast: (m) => broadcasts.push(m),
    getContexts: () => contexts,
    getQuotas: () => quotas,
    getUsageDetail: (tid) => usageDetails.get(tid) ?? null,
    getStreamSnapshot: async (task, session): Promise<SessionStreamState> => ({
      taskId: task.id,
      sessionId: session?.id ?? '',
      agent: task.agent,
      rev: 1,
      blocks: [
        { id: 'u1', kind: 'user', text: 'trigger', at: Date.now() - 1000 },
        {
          id: 'st1',
          kind: 'step',
          at: Date.now() - 500,
          thinking: 'analyzing code',
          tools: [{ id: 't1', name: 'Read', summary: 'server/rooms.ts', status: 'done' }],
        },
      ],
      live: null,
      prompt: null,
      subagents: [],
      todos: [],
    }),
    resolvePermissionMode: (_agent, override) => override ?? 'full',
    resolveCliMeta: () => undefined,
    refreshGit: () => {},
  });

  const rooms = createMgr();

  return {
    dir,
    stateDir,
    repoDir,
    store,
    project,
    rooms,
    createMgr,
    liveSessions,
    spawned,
    enqueued,
    rawInputs,
    clearedInterrupts,
    killed,
    broadcasts,
    contexts,
    quotas,
    usageDetails,
    mockSessions,
  };
}

describe('rooms: mention & handoff parsing', () => {
  const sampleRoles: BotRole[] = [
    { id: 'frontend', name: '前端设计师', avatar: 'palette', color: '#e06c9f', description: '', systemPrompt: 'x', agent: 'claude', readOnly: false, createdAt: 1, updatedAt: 1 },
    { id: 'fe-short', name: '前端', avatar: 'code', color: '#8baeda', description: '', systemPrompt: 'x', agent: 'claude', readOnly: false, createdAt: 1, updatedAt: 1 },
    { id: 'ideator', name: '点子王', avatar: 'bulb', color: '#e2a856', description: '', systemPrompt: 'x', agent: 'agy', readOnly: true, createdAt: 1, updatedAt: 1 },
    { id: 'reviewer', name: '审查官', avatar: 'shield', color: '#56b89a', description: '', systemPrompt: 'x', agent: 'codex', readOnly: true, createdAt: 1, updatedAt: 1 },
  ];
  const memberIds = sampleRoles.map(r => r.id);

  it('parses mentions in order, favors longest match, ignores code blocks and emails, and expands @全体只读', () => {
    const text = [
      '请先看 `const x = "@前端"` 和邮箱 user@reviewer.com：',
      '```ts\n// @点子王 inside fenced code must be ignored\n```',
      '先让 @前端设计师 改样式，再让 @全体只读 一起把关，重复 @前端设计师 只触发一次。',
    ].join('\n');
    expect(parseRoomMentions(text, sampleRoles, memberIds)).toEqual(['frontend', 'ideator', 'reviewer']);
  });

  it('separates explicit [[HANDOFF:@role]] protocol from informal mentions and blocks self-handoff', () => {
    const reply = [
      '我同意 @前端设计师 的想法，也建议我自己 @审查官 之后再看看。',
      '[[HANDOFF:@审查官]] 自交棒应被忽略',
      '[[HANDOFF:@点子王]] 请给两个备选动效方案',
    ].join('\n');
    const parsed = parseBotHandoffs(reply, sampleRoles, memberIds, 'reviewer');
    expect(parsed.explicit).toEqual([{ roleId: 'ideator', roleName: '点子王', reason: '请给两个备选动效方案' }]);
    expect(parsed.informal).toEqual([{ roleId: 'frontend', roleName: '前端设计师' }]);
  });

  it('classifies strict read-only vs soft read-only agy write-lock participation', () => {
    expect(isStrictReadOnly({ readOnly: true, agent: 'claude' })).toBe(true);
    expect(isStrictReadOnly({ readOnly: true, agent: 'codex' })).toBe(true);
    expect(isStrictReadOnly({ readOnly: true, agent: 'agy' })).toBe(false);
    expect(needsRepoWriteLock({ readOnly: true, agent: 'agy' })).toBe(true);
    expect(needsRepoWriteLock({ readOnly: true, agent: 'codex' })).toBe(false);
    expect(needsRepoWriteLock({ readOnly: false, agent: 'claude' })).toBe(true);
  });
});

describe('agents buildLaunch: CLI read-only, model & per-role agy isolation', () => {
  it('enforces native read-only flags & model passthrough for claude, codex, and per-role agy dir', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-launch-ro-'));
    const roomDir = path.join(tmp, 'rooms', 'r1');
    const roleDir = path.join(tmp, 'agy-roles', 'ideator');

    const claudeRo = buildLaunch({
      agent: 'claude', sessionId: 's1', prompt: 'review', stateDir: tmp,
      model: 'sonnet', readOnly: true, extraDirs: [roomDir], instructions: 'be strict',
    });
    const claudeArgs = claudeRo.verbatimArgs ?? claudeRo.args.join(' ');
    expect(claudeArgs).toContain('--permission-mode');
    expect(claudeArgs).toContain('plan');
    expect(claudeArgs).toContain('--disallowedTools');
    expect(claudeArgs).toContain('Bash');
    expect(claudeArgs).toContain('ExitPlanMode');
    expect(claudeArgs).not.toContain('--dangerously-skip-permissions');
    expect(claudeArgs).toContain('--model');
    expect(claudeArgs).toContain('sonnet');
    expect(claudeArgs).toContain('--add-dir');

    const agyRo = buildLaunch({
      agent: 'agy', sessionId: 's-agy-ro', prompt: 'ideas', stateDir: tmp,
      model: 'gemini-4-neon-medium', readOnly: true, instructions: 'ro prompt', instructionsDir: roleDir, extraDirs: [roomDir],
    });
    const agyRoArgs = agyRo.verbatimArgs ?? agyRo.args.join(' ');
    expect(agyRoArgs).not.toContain('--dangerously-skip-permissions');

    const codexRo = buildLaunch({
      agent: 'codex', sessionId: 's2', prompt: 'audit', stateDir: tmp,
      model: 'gpt-5.4', readOnly: true, extraDirs: [roomDir],
    });
    expect(codexRo.args).toContain('-s');
    expect(codexRo.args).toContain('read-only');
    expect(codexRo.args).toContain('-a');
    expect(codexRo.args).toContain('never');
    expect(codexRo.args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(codexRo.args).toContain('-m');
    expect(codexRo.args).toContain('gpt-5.4');

    const agyRole = buildLaunch({
      agent: 'agy', sessionId: 's3', prompt: 'ideas', stateDir: tmp,
      model: 'gemini-4-neon-medium', instructions: 'role prompt', instructionsDir: roleDir, extraDirs: [roomDir],
    });
    const agyArgs = agyRole.verbatimArgs ?? agyRole.args.join(' ');
    expect(agyArgs).toContain('agy-roles');
    expect(agyArgs).not.toContain('agy-instructions');
    expect(fs.readFileSync(path.join(roleDir, 'AGENTS.md'), 'utf8')).toContain('role prompt');
  });
});

describe('rooms: repo-wide write lock, anti-loop guards, isolation, delta context & compaction', () => {
  it('serializes write bots across rooms on the same repo while allowing strict read-only bots in parallel', async () => {
    const h = makeHarness();
    const room1 = h.rooms.createRoom({ projectId: h.project.id, title: '大厅1', roleIds: ['reviewer', 'frontend', 'backend'] });
    const room2 = h.rooms.createRoom({ projectId: h.project.id, title: '大厅2', roleIds: ['backend'] });

    // Trigger strict readOnly (@审查官/codex) + two write bots (@前端设计师, @后端大师) in one message
    h.rooms.sendHumanMessage(room1.id, { content: '请 @审查官 @前端设计师 @后端大师 协同处理' });
    await new Promise(r => setTimeout(r, 30));

    // Reviewer (strict readOnly) and Frontend (first writer) both start in parallel; Backend waits on repo write lock
    expect(new Set(h.spawned.map(s => h.store.getTask(s.opts.taskId)?.roomRoleId))).toEqual(new Set(['reviewer', 'frontend']));
    expect(h.rooms.getRoom(room1.id).members.backend.status).toBe('queued');
    expect(h.rooms.getRoom(room1.id).members.backend.queueReason).toBe('write_lock');

    // A write bot in a SECOND room on the same repo must ALSO wait on the repo-wide write lock!
    h.rooms.sendHumanMessage(room2.id, { content: '@后端大师 请同时修改同仓库' });
    await new Promise(r => setTimeout(r, 30));
    expect(h.spawned.length).toBe(2);
    expect(h.rooms.getRoom(room2.id).members.backend.queueReason).toBe('write_lock');

    // Finish Frontend -> write lock releases -> room1 Backend automatically dequeues with Frontend's reply in context!
    const feSpawn = h.spawned.find(s => h.store.getTask(s.opts.taskId)?.roomRoleId === 'frontend')!;
    const feTask = h.store.getTask(feSpawn.opts.taskId)!;
    const feSess = h.liveSessions.get(feSpawn.id)!;
    feSess.status = 'idle';
    await h.rooms.onMemberStop({ task: feTask, session: feSess, replyText: '前端组件已完成，新增按钮样式', canceledOrLimit: false });
    await new Promise(r => setTimeout(r, 30));

    expect(h.spawned.length).toBe(3);
    const beSpawn = h.spawned[2];
    expect(h.store.getTask(beSpawn.opts.taskId)?.roomRoleId).toBe('backend');
    // Backend sees Frontend's completed reply because payload is built at dequeue time!
    expect(beSpawn.opts.prompt).toContain('前端组件已完成');
  });

  it('blocks room member tasks from calling collab peer/delegate APIs with 403 and hides them from PEERS.md', async () => {
    const h = makeHarness();
    const room = h.rooms.createRoom({ projectId: h.project.id, title: '隔离测试', roleIds: ['reviewer'] });
    h.rooms.sendHumanMessage(room.id, { content: '@审查官 检查隔离' });
    await new Promise(r => setTimeout(r, 30));

    const botSpawn = h.spawned[0];
    expect(botSpawn.opts.disablePeerToken).toBe(true);

    const collab = createCollabManager({
      stateDir: h.stateDir,
      store: h.store,
      sessions: h.mockSessions,
      availableAgents: () => ['claude', 'codex', 'agy'],
      createPeerTask: () => { throw new Error('should never spawn'); },
      closeDelegation: (t) => t,
      deliverToTask: () => { throw new Error('should never deliver'); },
    });

    collab.syncProjectPeers(h.project.id);
    const peersMd = fs.readFileSync(path.join(h.stateDir, 'collab', h.project.id, 'PEERS.md'), 'utf8');
    expect(peersMd).not.toContain('审查官');

    expect(() => collab.delegate(botSpawn.id, { agent: 'claude', note: 'escape room' })).toThrow(/群聊大厅成员禁止/);
    expect(() => collab.sendPeer(botSpawn.id, { target: 'claude', note: 'escape' })).toThrow(/群聊大厅成员禁止/);
  });

  it('prevents infinite loops: informal @ never triggers, disabled handoff suggests button, enabled handoff breaks cycles & hop caps', async () => {
    const h = makeHarness();
    const room = h.rooms.createRoom({
      projectId: h.project.id,
      title: '防死循环测试',
      roleIds: ['reviewer', 'pm', 'ideator'],
      guard: { allowAgentHandoff: false, maxChainHops: 2, maxTurnsPerTrigger: 4, cooldownMs: 0 },
    });

    // 1. Default allowAgentHandoff = false: even explicit [[HANDOFF]] does NOT auto-trigger
    h.rooms.sendHumanMessage(room.id, { content: '@审查官 请评估' });
    await new Promise(r => setTimeout(r, 30));
    const s1 = h.spawned[0];
    await h.rooms.onMemberStop({
      task: h.store.getTask(s1.opts.taskId)!,
      session: h.liveSessions.get(s1.id)!,
      replyText: '我提到 @点子王 了。\n[[HANDOFF:@项目经理]] 请拆任务',
      canceledOrLimit: false,
    });
    await new Promise(r => setTimeout(r, 30));
    expect(h.spawned.length).toBe(1); // zero auto-triggers!
    const hist1 = h.rooms.getRoomHistory(room.id).messages;
    const botReply1 = hist1.find(m => m.senderKind === 'bot')!;
    expect(botReply1.suggestedHandoffs?.map(x => x.roleId)).toEqual(['pm', 'ideator']);

    // 2. Enable allowAgentHandoff = true, test cycle detection (reviewer -> pm -> reviewer MUST be blocked!)
    h.rooms.updateRoom(room.id, { guard: { allowAgentHandoff: true, maxChainHops: 3, maxTurnsPerTrigger: 6, cooldownMs: 0 } });
    h.liveSessions.get(s1.id)!.status = 'idle';
    h.rooms.sendHumanMessage(room.id, { content: '@审查官 开始链式测试' });
    await new Promise(r => setTimeout(r, 30));
    await h.rooms.onMemberStop({
      task: h.store.getTask(s1.opts.taskId)!,
      session: h.liveSessions.get(s1.id)!,
      replyText: '转给 PM。\n[[HANDOFF:@项目经理]] 请确认排期',
      canceledOrLimit: false,
    });
    await new Promise(r => setTimeout(r, 30));
    // PM was auto-triggered (hop 1)
    expect(h.spawned.length).toBe(2);
    const pmSpawn = h.spawned[1];
    expect(h.store.getTask(pmSpawn.opts.taskId)?.roomRoleId).toBe('pm');

    // PM tries to handoff BACK to reviewer (A -> B -> A cycle) -> MUST be circuit-broken!
    await h.rooms.onMemberStop({
      task: h.store.getTask(pmSpawn.opts.taskId)!,
      session: h.liveSessions.get(pmSpawn.id)!,
      replyText: '踢回审查官。\n[[HANDOFF:@审查官]] 再审一次',
      canceledOrLimit: false,
    });
    await new Promise(r => setTimeout(r, 30));
    expect(h.enqueued.filter(e => e.id === s1.id).length).toBe(1); // Only the earlier human trigger, NO cycle!
    const pmMsg = h.rooms.getRoomHistory(room.id).messages.at(-1)!;
    expect(pmMsg.handoffBlockedReason).toContain('环路');
  });

  it('delivers complete delta context on warm follow-up and spills >6KB payloads to inbox file without truncation', async () => {
    const h = makeHarness();
    const room = h.rooms.createRoom({ projectId: h.project.id, title: '完整上下文测试', roleIds: ['reviewer'] });

    // Cold start
    h.rooms.sendHumanMessage(room.id, { content: '@审查官 第一句短问题' });
    await new Promise(r => setTimeout(r, 30));
    const s1 = h.spawned[0];
    const task1 = h.store.getTask(s1.opts.taskId)!;
    const sess1 = h.liveSessions.get(s1.id)!;
    sess1.status = 'idle';
    await h.rooms.onMemberStop({ task: task1, session: sess1, replyText: '收到第一句', canceledOrLimit: false });

    // Send a huge > 6KB human message mentioning @审查官
    const hugeBody = '超长业务需求细节：' + '详细字段说明A1234567890。'.repeat(420);
    expect(Buffer.byteLength(hugeBody, 'utf8')).toBeGreaterThan(ROOM_INBOX_SPILLOVER_BYTES);
    h.rooms.sendHumanMessage(room.id, { content: `@审查官 ${hugeBody}` });
    await new Promise(r => setTimeout(r, 30));

    expect(h.enqueued.length).toBe(1);
    const warmPrompt = h.enqueued[0].text;
    // Spilled to inbox file!
    expect(warmPrompt).toContain('已无损写入文件');
    const fileMatch = warmPrompt.match(/文件：([^\n]+)/);
    expect(fileMatch).toBeTruthy();
    const inboxContent = fs.readFileSync(fileMatch![1].trim(), 'utf8');
    expect(inboxContent).toContain(hugeBody);
    // Warm delta must NOT re-send message #1!
    expect(inboxContent).not.toContain('第一句短问题');
  });

  it('supports compaction checkpoints, lossless member reset preserving usage, diagnostics aggregation, and reboot reconciliation', async () => {
    const h = makeHarness();
    const room = h.rooms.createRoom({ projectId: h.project.id, title: '诊断与压缩测试', roleIds: ['reviewer'] });

    // Generate 10 messages so compaction has plenty to fold
    for (let i = 1; i <= 10; i++) {
      h.rooms.sendHumanMessage(room.id, { content: `讨论轮次 ${i}：修改 server/rooms.ts 与 web/src/RoomHall.tsx 的细节 ${'内容'.repeat(20)}` });
    }
    h.rooms.sendHumanMessage(room.id, { content: '@审查官 请总结' });
    await new Promise(r => setTimeout(r, 30));
    const s1 = h.spawned[0];
    const task1 = h.store.getTask(s1.opts.taskId)!;
    const sess1 = h.liveSessions.get(s1.id)!;
    sess1.status = 'idle';
    await h.rooms.onMemberStop({ task: task1, session: sess1, replyText: '总结完毕', canceledOrLimit: false });

    // Inject live context + usage anomaly + quota to verify diagnostics integration
    h.contexts[sess1.id] = {
      model: 'gpt-5.4',
      usedTokens: 180_000,
      contextWindowSize: 200_000,
      usedPercent: 90,
      cachedTokens: 40_000,
      uncachedTokens: 140_000,
      cacheHitRate: 0.22,
      updatedAt: Date.now(),
    };
    h.quotas.codex = {
      at: Date.now(),
      windows: [{ label: '5h', usedPercent: 96, resetsAt: Date.now() + 3600_000, windowMinutes: 300 }],
    };

    const diag = h.rooms.getDiagnostics(room.id);
    expect(diag.roomHealth).toBe('critical');
    expect(diag.members[0].health).toBe('critical');
    expect(diag.members[0].recommendations.some(r => r.includes('/compact'))).toBe(true);
    expect(diag.members[0].recommendations.some(r => r.includes('额度即将耗尽'))).toBe(true);

    // Compact room history
    const { checkpoint } = await h.rooms.compactRoom(room.id, { keepRecent: 4, useAi: false });
    expect(checkpoint.sourceMessagesCount).toBeGreaterThanOrEqual(6);
    expect(checkpoint.summary).toContain('server/rooms.ts');
    // Original raw messages are 100% preserved
    expect(h.rooms.getRoomHistory(room.id).messages.length).toBeGreaterThanOrEqual(12);

    // Lossless member reset retires old task (keeps historical usage queryable!) and resets cursor to 0
    const afterReset = await h.rooms.resetMemberContext(room.id, 'reviewer');
    expect(afterReset.members.reviewer.taskId).toBeNull();
    expect(afterReset.members.reviewer.lastDeliveredSeq).toBe(0);
    expect(afterReset.members.reviewer.retiredTaskIds).toContain(task1.id);
    expect(h.store.getTask(task1.id)?.phase).toBe('archived');

    // Reboot reconciliation restores lastSeq & checkpoints from disk cleanly (reloading fresh store from state.json!)
    const freshStore = createFileStore(path.join(h.stateDir, 'state.json'));
    const mgr2 = createRoomManager({
      stateDir: h.stateDir,
      store: freshStore,
      sessions: h.mockSessions,
      availableAgents: () => ['claude', 'codex', 'agy', 'fake'],
      broadcast: () => {},
      getContexts: () => h.contexts,
      getQuotas: () => h.quotas,
      getUsageDetail: () => null,
      getStreamSnapshot: async () => ({
        taskId: '', sessionId: '', agent: 'fake', rev: 1, blocks: [], live: null, prompt: null, subagents: [], todos: [],
      }),
      resolvePermissionMode: (_a, o) => o ?? 'full',
      resolveCliMeta: () => undefined,
      refreshGit: () => {},
    });
    const restored = mgr2.getRoom(room.id);
    expect(restored.lastSeq).toBe(afterReset.lastSeq);
    expect(mgr2.getRoomHistory(room.id).checkpoints.length).toBeGreaterThanOrEqual(1);
    expect(buildDeterministicCheckpointSummary([])).toContain('无有效正文');
  });

  it('preserves concurrent peer & human messages in warm delta without skipping or self-echo (P0-1)', async () => {
    const h = makeHarness();
    const room = h.rooms.createRoom({ projectId: h.project.id, title: '并发增量测试', roleIds: ['reviewer', 'pm'] });

    // Trigger both strict readOnly roles in parallel at #1
    h.rooms.sendHumanMessage(room.id, { content: '@审查官 @项目经理 一起看方案' });
    await new Promise(r => setTimeout(r, 30));
    expect(h.spawned.length).toBe(2);

    const revSpawn = h.spawned.find(s => h.store.getTask(s.opts.taskId)?.roomRoleId === 'reviewer')!;
    const pmSpawn = h.spawned.find(s => h.store.getTask(s.opts.taskId)?.roomRoleId === 'pm')!;

    // Human posts an unmentioned follow-up #2 while both bots are still running
    h.rooms.sendHumanMessage(room.id, { content: '补充硬约束：必须兼容 Windows ConPTY' });

    // PM finishes first (#3)
    h.liveSessions.get(pmSpawn.id)!.status = 'idle';
    await h.rooms.onMemberStop({
      task: h.store.getTask(pmSpawn.opts.taskId)!,
      session: h.liveSessions.get(pmSpawn.id)!,
      replyText: 'PM结论：分三阶段交付',
      canceledOrLimit: false,
    });

    // Reviewer finishes second (#4) -> cursor must NOT jump past #2 and #3!
    h.liveSessions.get(revSpawn.id)!.status = 'idle';
    await h.rooms.onMemberStop({
      task: h.store.getTask(revSpawn.opts.taskId)!,
      session: h.liveSessions.get(revSpawn.id)!,
      replyText: '审查官首轮结论：接口需要幂等',
      canceledOrLimit: false,
    });

    // Trigger Reviewer again (#5): warm delta MUST include #2 and #3, and MUST NOT echo its own #4!
    h.rooms.sendHumanMessage(room.id, { content: '请让@审查官核对一下 PM 的分期和我的补充约束' });
    await new Promise(r => setTimeout(r, 30));
    expect(h.enqueued.length).toBe(1);
    const delta = h.enqueued[0].text;
    expect(delta).toContain('必须兼容 Windows ConPTY');
    expect(delta).toContain('PM结论：分三阶段交付');
    expect(delta).not.toContain('审查官首轮结论：接口需要幂等');
  });

  it('prevents role config drift from reusing stale writable PTY and isolates per-room agy-roles dirs (P0-3, P0-11)', async () => {
    const h = makeHarness();
    const room1 = h.rooms.createRoom({ projectId: h.project.id, title: '房间A', roleIds: ['backend', 'ideator'] });
    const room2 = h.rooms.createRoom({ projectId: h.project.id, title: '房间B', roleIds: ['ideator'] });

    // Spawn writable backend & agy ideator in room1
    h.rooms.sendHumanMessage(room1.id, { content: '@后端大师 @点子王 启动' });
    await new Promise(r => setTimeout(r, 30));
    const be1 = h.spawned.find(s => h.store.getTask(s.opts.taskId)?.roomRoleId === 'backend')!;
    expect(be1.opts.readOnly).toBe(false);
    h.liveSessions.get(be1.id)!.status = 'idle';
    await h.rooms.onMemberStop({
      task: h.store.getTask(be1.opts.taskId)!,
      session: h.liveSessions.get(be1.id)!,
      replyText: '后端完成',
      canceledOrLimit: false,
    });
    await new Promise(r => setTimeout(r, 30));
    const id1 = h.spawned.find(s => h.store.getTask(s.opts.taskId)?.roomRoleId === 'ideator')!;
    h.liveSessions.get(id1.id)!.status = 'idle';
    await h.rooms.onMemberStop({
      task: h.store.getTask(id1.opts.taskId)!,
      session: h.liveSessions.get(id1.id)!,
      replyText: '点子1',
      canceledOrLimit: false,
    });

    // Spawn ideator in room2 -> instructionsDir MUST be isolated per room!
    h.rooms.sendHumanMessage(room2.id, { content: '@点子王 在房间B发言' });
    await new Promise(r => setTimeout(r, 30));
    const id2 = h.spawned.at(-1)!;
    expect(id1.opts.instructionsDir).toContain(room1.id);
    expect(id2.opts.instructionsDir).toContain(room2.id);
    expect(id1.opts.instructionsDir).not.toBe(id2.opts.instructionsDir);

    // Edit backend role from writable -> readOnly: idle session must be retired and next dispatch spawns fresh readOnly PTY
    h.rooms.updateRole('backend', { readOnly: true });
    expect(h.rooms.getRoom(room1.id).members.backend.sessionId).toBeNull();
    h.rooms.sendHumanMessage(room1.id, { content: '@后端大师 只读复查' });
    await new Promise(r => setTimeout(r, 30));
    const be2 = h.spawned.at(-1)!;
    expect(be2.id).not.toBe(be1.id);
    expect(be2.opts.readOnly).toBe(true);
  });

  it('handles releaseWriteLock, stopMember, needs_you reset, warm-fallback lock retention, two-phase deleteRole & code-block handoff stripping', async () => {
    const h = makeHarness();
    const room1 = h.rooms.createRoom({ projectId: h.project.id, title: '锁测试1', roleIds: ['frontend', 'backend'] });
    const room2 = h.rooms.createRoom({ projectId: h.project.id, title: '锁测试2', roleIds: ['frontend'] });

    // Start frontend in room1 (holds write lock), queue backend behind it
    h.rooms.sendHumanMessage(room1.id, { content: '@前端设计师 @后端大师 顺序改码' });
    await new Promise(r => setTimeout(r, 30));
    const feSpawn = h.spawned[0];
    // Simulate frontend stalled in needs_you
    h.liveSessions.get(feSpawn.id)!.status = 'needs_you';
    h.rooms.onSessionChange(h.liveSessions.get(feSpawn.id)!);
    expect(h.rooms.getRoom(room1.id).members.frontend.status).toBe('needs_you');
    expect(h.rooms.getRoom(room1.id).writeLock?.stalled).toBe(true);

    // deleteRole must validate ALL rooms before mutating room2 (two-phase check)
    expect(() => h.rooms.deleteRole('frontend')).toThrow(/正在群聊/);
    expect(h.rooms.getRoom(room2.id).members.frontend).toBeDefined();

    // releaseWriteLock kills stalled holder, updates status cleanly (not overwritten to working!), and wakes backend
    h.rooms.releaseWriteLock(room1.id);
    await new Promise(r => setTimeout(r, 30));
    expect(h.killed).toContain(feSpawn.id);
    expect(h.rooms.getRoom(room1.id).members.frontend.status).toBe('exited');
    expect(h.spawned.length).toBe(2);
    const beSpawn = h.spawned[1];
    expect(h.store.getTask(beSpawn.opts.taskId)?.roomRoleId).toBe('backend');

    // stopMember stops backend individually and releases lock
    h.rooms.stopMember(room1.id, 'backend');
    expect(h.rooms.getRoom(room1.id).writeLock).toBeNull();

    // parseBotHandoffs ignores [[HANDOFF:@...]] inside fenced code blocks (P1-1)
    const roles = h.rooms.listRoles();
    const quoted = '示例协议：\n```md\n[[HANDOFF:@后端大师]] 代码块里的示例\n```';
    expect(parseBotHandoffs(quoted, roles, ['frontend', 'backend'], 'frontend').explicit).toEqual([]);

    // Archived room rejects new messages
    h.rooms.updateRoom(room2.id, { archived: true });
    expect(() => h.rooms.sendHumanMessage(room2.id, { content: '@前端设计师 你好' })).toThrow(/已归档/);

    // Attachment references & mobile sanitization (P0-8, P0-9)
    const attName = '1796200000000-abcd1234-spec.png';
    const sent = h.rooms.sendHumanMessage(room1.id, { content: '' }, [`/tmp/attachments/${attName}`]);
    expect(h.rooms.getReferencedAttachments().has(attName)).toBe(true);

    const mobSnap = sanitizeSnapshotForMobile({
      projects: [h.project],
      tasks: h.store.tasks(),
      sessions: [...h.liveSessions.values()],
      cards: [],
      roles: h.rooms.listRoles(),
      rooms: h.rooms.listRooms(),
      agents: ['fake'],
      settings: h.store.settings(),
      git: {},
      quota: {},
    });
    expect(mobSnap.roles).toBeUndefined();
    expect(mobSnap.rooms).toBeUndefined();
    expect(mobSnap.tasks.some(t => t.roomId)).toBe(false);
    expect(filterAndSanitizeMobileServerMsg({ t: 'room-message', roomId: room1.id, message: sent.message }, {})).toBeNull();
  });

  it('defers write-lock handoff until async PTY actually exits, preserves needs_you on enqueue, and rejects generic CLIs (R2 fixes)', async () => {
    const h = makeHarness();
    // Override mock kill to simulate async Windows ConPTY exit (does NOT mark exited synchronously!)
    let deferredExitSessionId: string | null = null;
    (h.mockSessions as unknown as { kill: (id: string) => void }).kill = (id: string) => {
      h.killed.push(id);
      deferredExitSessionId = id;
    };

    // Generic CLI without lifecycle hooks must be rejected at role creation
    expect(() => h.rooms.createRole({ name: '通用助手', systemPrompt: 'test', agent: 'opencode', readOnly: false })).toThrow(/仅支持深度适配/);

    const room = h.rooms.createRoom({ projectId: h.project.id, title: '异步退出测试', roleIds: ['frontend', 'backend', 'reviewer'] });
    h.rooms.sendHumanMessage(room.id, { content: '@前端设计师 @后端大师 @审查官 启动' });
    await new Promise(r => setTimeout(r, 30));

    const feSpawn = h.spawned.find(s => h.store.getTask(s.opts.taskId)?.roomRoleId === 'frontend')!;
    const revSpawn = h.spawned.find(s => h.store.getTask(s.opts.taskId)?.roomRoleId === 'reviewer')!;
    expect(h.spawned.length).toBe(2); // frontend + reviewer; backend queued

    // Mark reviewer as needs_you; sending another @reviewer MUST NOT overwrite needs_you to queued!
    h.liveSessions.get(revSpawn.id)!.status = 'needs_you';
    h.rooms.onSessionChange(h.liveSessions.get(revSpawn.id)!);
    expect(h.rooms.getRoom(room.id).members.reviewer.status).toBe('needs_you');
    h.rooms.sendHumanMessage(room.id, { content: '@审查官 再次提醒' });
    expect(h.rooms.getRoom(room.id).members.reviewer.status).toBe('needs_you');

    // Force-release write lock while frontend PTY has NOT exited yet -> backend MUST NOT start yet!
    h.rooms.releaseWriteLock(room.id);
    await new Promise(r => setTimeout(r, 30));
    expect(deferredExitSessionId).toBe(feSpawn.id);
    expect(h.spawned.length).toBe(2); // Backend still waiting until old PTY exits!
    expect(h.rooms.getRoom(room.id).writeLock?.roleId).toBe('frontend');

    // Now the killed PTY actually emits status='exited' -> lock releases and backend starts immediately!
    const feSess = h.liveSessions.get(feSpawn.id)!;
    feSess.status = 'exited';
    h.rooms.onSessionChange(feSess);
    await new Promise(r => setTimeout(r, 30));
    expect(h.spawned.length).toBe(3);
    expect(h.store.getTask(h.spawned[2].opts.taskId)?.roomRoleId).toBe('backend');
  });

  it('rolls back cursor, releases repo write lock, resets member to idle, and wakes queued writer when hot-session delivery fails', async () => {
    const h = makeHarness();
    const room = h.rooms.createRoom({ projectId: h.project.id, title: '热投递失败回滚测试', roleIds: ['frontend', 'backend'] });

    // Round 1: cold-start frontend and finish cleanly so its session stays warm.
    h.rooms.sendHumanMessage(room.id, { content: '@前端设计师 第一轮初始化' });
    await new Promise(r => setTimeout(r, 30));
    const feSpawn = h.spawned.find(s => h.store.getTask(s.opts.taskId)?.roomRoleId === 'frontend')!;
    const feTask = h.store.getTask(feSpawn.opts.taskId)!;
    const feSess = h.liveSessions.get(feSpawn.id)!;
    feSess.status = 'needs_you';
    await h.rooms.onMemberStop({ task: feTask, session: feSess, replyText: '第一轮已完成', canceledOrLimit: false });
    await new Promise(r => setTimeout(r, 30));
    const seqAfterR1 = h.rooms.getRoom(room.id).members.frontend.lastDeliveredSeq;
    expect(seqAfterR1).toBeGreaterThan(0);

    // Round 2: dispatch warm frontend + queue backend behind frontend's repo write lock.
    h.rooms.sendHumanMessage(room.id, { content: '@前端设计师 @后端大师 第二轮协作' });
    await new Promise(r => setTimeout(r, 30));
    expect(h.enqueued.length).toBe(1);
    const hotDispatch = h.enqueued[0];
    expect(hotDispatch.opts?.onDeliveryFailed).toBeTypeOf('function');
    expect(h.rooms.getRoom(room.id).members.frontend.lastDeliveredSeq).toBeGreaterThan(seqAfterR1);
    expect(h.rooms.getRoom(room.id).writeLock?.roleId).toBe('frontend');
    expect(h.rooms.getRoom(room.id).members.backend.queueReason).toBe('write_lock');

    // Simulate unacked/failed delivery on warm frontend session -> cursor rolls back, write lock releases, backend wakes!
    hotDispatch.opts!.onDeliveryFailed!();
    await new Promise(r => setTimeout(r, 30));
    const roomAfterFail = h.rooms.getRoom(room.id);
    expect(roomAfterFail.members.frontend.status).toBe('idle');
    expect(roomAfterFail.members.frontend.lastDeliveredSeq).toBe(seqAfterR1);
    expect(roomAfterFail.members.frontend.lastError).toContain('自动投递未生效');
    expect(roomAfterFail.writeLock?.roleId).toBe('backend');
    expect(h.spawned.some(s => h.store.getTask(s.opts.taskId)?.roomRoleId === 'backend')).toBe(true);
  });

  it('end-to-end with real SessionManager: human @bot warm agy dispatch unacked on empty prompt rolls back cursor, frees repo write lock, and wakes queued writer', async () => {
    vi.useFakeTimers();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-rooms-e2e-unacked-'));
    const stateDir = path.join(dir, 'state');
    const repoDir = path.join(dir, 'repo');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(repoDir, { recursive: true });

    const dataCbs: Array<(d: string) => void> = [];
    const exitCbs: Array<(e: { exitCode: number }) => void> = [];
    const writesByIdx: string[][] = [];
    vi.spyOn(pty, 'spawn').mockImplementation((() => {
      const idx = writesByIdx.length;
      const writes: string[] = [];
      writesByIdx.push(writes);
      return {
        pid: 9400 + idx, cols: 111, rows: 36, process: 'agy', handleFlowControl: false,
        onData: (cb: (d: string) => void) => { dataCbs[idx] = cb; return { dispose() {} }; },
        onExit: (cb: (e: { exitCode: number }) => void) => { exitCbs[idx] = cb; return { dispose() {} }; },
        write: (d: string) => { writes.push(d); },
        resize() {}, kill() { exitCbs[idx]?.({ exitCode: 0 }); },
        pause() {}, resume() {}, clear() {},
      };
    }) as typeof pty.spawn);

    const store = createFileStore(path.join(stateDir, 'state.json'));
    const project: Project = { id: 'p1', name: 'DemoRepo', path: repoDir, createdAt: Date.now() };
    store.addProject(project);
    const sessions = new SessionManager({ port: 47899, token: 't', stateDir, conptyChunking: false });
    const rooms = createRoomManager({
      stateDir,
      store,
      sessions,
      availableAgents: () => ['agy'],
      broadcast: () => {},
      getContexts: () => ({}),
      getQuotas: () => ({}),
      getUsageDetail: () => null,
      getStreamSnapshot: async (task, session): Promise<SessionStreamState> => ({
        taskId: task.id, sessionId: session?.id ?? '', agent: task.agent, rev: 1,
        blocks: [], live: null, prompt: null, subagents: [], todos: [],
      }),
      resolvePermissionMode: (_agent, override) => override ?? 'full',
      resolveCliMeta: () => undefined,
      refreshGit: () => {},
    });

    try {
      const feRole = rooms.createRole({ name: '前端写手', systemPrompt: 'fe', agent: 'agy', readOnly: false });
      const beRole = rooms.createRole({ name: '后端写手', systemPrompt: 'be', agent: 'agy', readOnly: false });
      const room = rooms.createRoom({ projectId: project.id, title: '真实会话回滚测试', roleIds: [feRole.id, beRole.id] });

      // Round 1: cold-start frontend (`agy`), complete cleanly so session stays warm and hookSeen === true.
      rooms.sendHumanMessage(room.id, { content: '@前端写手 初始化' });
      await vi.advanceTimersByTimeAsync(50);
      expect(writesByIdx).toHaveLength(1);
      const feSid = rooms.getRoom(room.id).members[feRole.id].sessionId!;
      const feTask = store.getTask(rooms.getRoom(room.id).members[feRole.id].taskId!)!;
      dataCbs[0]('\x1b[?1049h\x1b[?2004h\x1b[32;1H──────────────────────────────────────────\x1b[33;1H> Auto mode: ask anything\x1b[34;1H──────────────────────────────────────────');
      sessions.hook({ sessionId: feSid, agent: 'agy', event: 'SessionStart', at: Date.now(), payload: { conversationId: 'conv-rm1', workspacePaths: [repoDir, path.join(stateDir, 'agy-hooks')] } });
      sessions.hook({ sessionId: feSid, agent: 'agy', event: 'PreInvocation', at: Date.now(), payload: { conversationId: 'conv-rm1' } });
      sessions.hook({ sessionId: feSid, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-rm1', fullyIdle: true } });
      await rooms.onMemberStop({ task: feTask, session: sessions.list().find(s => s.id === feSid)!, replyText: '初始化完成', canceledOrLimit: false });
      await vi.advanceTimersByTimeAsync(2000);
      const seqAfterR1 = rooms.getRoom(room.id).members[feRole.id].lastDeliveredSeq;
      expect(seqAfterR1).toBeGreaterThan(0);

      // Round 2: HUMAN `@前端写手 @后端写手` -> dispatches warm frontend (`system: false`!) and queues backend behind write_lock.
      rooms.sendHumanMessage(room.id, { content: '@前端写手 @后端写手 第二轮修改' });
      await vi.advanceTimersByTimeAsync(1000);
      expect(writesByIdx[0].at(-1)).toBe('\r'); // warm frontend paste + Enter written!
      expect(rooms.getRoom(room.id).members[feRole.id].lastDeliveredSeq).toBeGreaterThan(seqAfterR1);
      expect(rooms.getRoom(room.id).writeLock?.roleId).toBe(feRole.id);
      expect(rooms.getRoom(room.id).members[beRole.id].queueReason).toBe('write_lock');

      // Frontend agy silently swallows Round 2 on empty prompt (no PreInvocation) ->
      // at T+6s real SessionManager fires rooms' onDeliveryFailed: rolls back cursor, frees write lock, spawns backend!
      await vi.advanceTimersByTimeAsync(6500);
      const roomAfter = rooms.getRoom(room.id);
      expect(roomAfter.members[feRole.id].status).toBe('idle');
      expect(roomAfter.members[feRole.id].lastDeliveredSeq).toBe(seqAfterR1);
      expect(roomAfter.members[feRole.id].lastError).toContain('自动投递未生效');
      expect(roomAfter.writeLock?.roleId).toBe(beRole.id);
      expect(writesByIdx).toHaveLength(2); // Backend writer actually spawned once lock released!
    } finally {
      for (const cb of exitCbs) cb?.({ exitCode: 0 });
      await sessions.killAll();
      vi.useRealTimers();
      vi.restoreAllMocks();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
