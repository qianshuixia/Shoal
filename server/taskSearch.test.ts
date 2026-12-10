import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SessionInfo, Task } from '../shared/protocol.ts';
import { createMobileScrubber, sanitizeTaskForMobile } from './mobile.ts';
import type { SessionManager } from './sessions.ts';
import { createMemoryStore } from './store.ts';
import { createTaskSearcher } from './taskSearch.ts';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('server/taskSearch', () => {
  it('finds keywords inside CLI transcripts, excludes room tasks, and prevents mobile path-oracle & tail leaks', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-tsearch-'));
    tempDirs.push(dir);
    const secretRoot = process.platform === 'win32'
      ? 'Z:\\very-long-private-enterprise-workspace\\nested-dept-alpha\\sub-folder-beta\\sub-folder-gamma'
      : '/Volumes/very-long-private-enterprise-workspace/nested-dept-alpha/sub-folder-beta/sub-folder-gamma';
    const sep = process.platform === 'win32' ? '\\' : '/';
    const longSecretPath = `${secretRoot}${sep}super-secret-tail-config.yaml`;

    const tp = path.join(dir, 'fake-session.jsonl');
    fs.writeFileSync(tp, [
      JSON.stringify({ role: 'user', text: `帮我查一下 D1 配额 7500 报错和 ${longSecretPath} 附近的配置` }),
      JSON.stringify({ role: 'assistant', text: '根因是全表扫描缺少联合索引，已生成修复 SQL。' }),
    ].join('\n'));

    const roomTp = path.join(dir, 'room-session.jsonl');
    fs.writeFileSync(roomTp, JSON.stringify({ role: 'user', text: '群聊里提到的 D1 配额 7500 报错' }));

    const store = createMemoryStore();
    store.addProject({ id: 'p1', name: 'shoal-web', path: secretRoot, createdAt: 1000 });
    const mainTask: Task = {
      id: 'task-1',
      projectId: 'p1',
      title: 'Prototype task',
      prompt: '',
      titleAuto: false,
      color: '#6ea8fe',
      agent: 'fake',
      sessionId: 'sess-1',
      createdAt: 1000,
      phase: 'active',
      phaseSince: 1000,
      lastActiveAt: 2000,
    };
    const roomTask: Task = {
      ...mainTask,
      id: 'task-room',
      sessionId: 'sess-room',
      roomId: 'room-1',
    };
    store.addTask(mainTask);
    store.addTask(roomTask);

    const sessions: SessionInfo[] = [
      {
        id: 'sess-1',
        taskId: 'task-1',
        agent: 'fake',
        status: 'exited',
        statusSince: 2000,
        startedAt: 1000,
        exitCode: 0,
        nativeSessionId: null,
        transcriptPath: tp,
        cols: 120,
        rows: 36,
      },
      {
        id: 'sess-room',
        taskId: 'task-room',
        agent: 'fake',
        status: 'idle',
        statusSince: 2000,
        startedAt: 1000,
        exitCode: null,
        nativeSessionId: null,
        transcriptPath: roomTp,
        cols: 120,
        rows: 36,
      },
    ];
    const fakeSessionMgr = { list: () => sessions } as unknown as SessionManager;
    const searcher = createTaskSearcher({ store, sessions: fakeSessionMgr });

    // 1. Transcript match excludes room task
    const res1 = await searcher.search('联合索引');
    expect(res1.hits).toHaveLength(1);
    expect(res1.hits[0].taskId).toBe('task-1');
    expect(res1.hits[0].source).toBe('transcript');
    expect(res1.hits[0].snippet).toContain('联合索引');

    // 2. Cross-field: title initials ("pt" -> "Prototype task") + transcript term
    const resInitials = await searcher.search('pt 联合索引');
    expect(resInitials.hits.map((h) => h.taskId)).toEqual(['task-1']);

    // 3. Mobile sanitize runs BEFORE matching AND BEFORE snippet slicing:
    //    - searching a private directory, spaced folder, or tail filename inside a long path returns ZERO hits (no path oracle)
    //    - searching a legitimate keyword next to that long path returns a snippet with ZERO leaked path tail
    const spacedPath = process.platform === 'win32'
      ? 'C:\\FixtureRepo\\Private Folder\\fixture-tail.txt'
      : '/Users/alice/Private Folder/fixture-tail.txt';
    const spacedScrubber = createMobileScrubber(dir, [secretRoot], { includeGenericAbsPaths: true });
    expect(spacedScrubber(`读取 ${spacedPath} 附近配置`)).toBe('读取 [本机路径] 附近配置');

    const delegSanitized = sanitizeTaskForMobile(
      {
        ...mainTask,
        delegation: { parentTaskId: 'p0', brief: `核查 ${spacedPath} 配置`, round: 1, createdAt: 1000 },
      },
      dir,
      [secretRoot],
    );
    expect(delegSanitized.delegation?.brief).not.toContain('fixture-tail.txt');
    expect(delegSanitized.delegation?.brief).toContain('[本机路径]');

    const mobOpts = {
      includeLocalPaths: false,
      sanitize: spacedScrubber,
    };
    expect((await searcher.search('nested-dept-alpha', mobOpts)).hits).toHaveLength(0);
    expect((await searcher.search('super-secret-tail-config.yaml', mobOpts)).hits).toHaveLength(0);

    const resMob = await searcher.search('7500', mobOpts);
    expect(resMob.hits).toHaveLength(1);
    expect(resMob.hits[0].snippet).not.toContain('nested-dept-alpha');
    expect(resMob.hits[0].snippet).not.toContain('super-secret-tail-config');
    expect(resMob.hits[0].snippet).toContain('[本机路径]');

    // 4. Short task handle + transcript term combination works on server search
    const handleRes = await searcher.search('task-1 联合索引');
    expect(handleRes.hits.map((h) => h.taskId)).toEqual(['task-1']);
  });

  it('flags omitted-middle transcripts as truncated on miss and falls back to agy nativeSessionId when transcriptPath is stale', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-tsearch-long-'));
    tempDirs.push(dir);

    // Build a transcript < 1.5MB whose middle turn is dropped by the 64K+128K head/tail budget.
    const longTp = path.join(dir, 'long.jsonl');
    const lines: string[] = [JSON.stringify({ role: 'user', text: '首轮唯一词 EARLY_MARKER_001' })];
    const filler = '中间讨论内容填充段落 '.repeat(220); // ~2400 chars per turn
    for (let i = 0; i < 60; i++) {
      lines.push(JSON.stringify({ role: 'assistant', text: `前半段 ${i} ${filler}` }));
    }
    lines.push(JSON.stringify({ role: 'assistant', text: '中段被裁切唯一词 MIDDLE_OMITTED_777' }));
    for (let i = 0; i < 70; i++) {
      lines.push(JSON.stringify({ role: 'assistant', text: `后半段 ${i} ${filler}` }));
    }
    lines.push(JSON.stringify({ role: 'assistant', text: '最终轮唯一词 LATE_MARKER_999' }));
    fs.writeFileSync(longTp, lines.join('\n'));

    // Prepare an agy brain transcript for nativeSessionId fallback when transcriptPath is stale.
    const prevAgyDir = process.env.AGY_CONFIG_DIR;
    const agyConvId = '11111111-2222-3333-4444-555555555555';
    const agyLogDir = path.join(dir, 'agy', 'brain', agyConvId, '.system_generated', 'logs');
    fs.mkdirSync(agyLogDir, { recursive: true });
    fs.writeFileSync(
      path.join(agyLogDir, 'transcript.jsonl'),
      JSON.stringify({ type: 'PLANNER_RESPONSE', content: '回退找到的 AGY_FALLBACK_TOKEN' }),
    );
    process.env.AGY_CONFIG_DIR = path.join(dir, 'agy');

    try {
      const archTp = path.join(dir, 'arch.jsonl');
      fs.writeFileSync(archTp, JSON.stringify({ role: 'assistant', text: '归档共享词 SHARED_TOKEN' }));
      const liveTp = path.join(dir, 'live.jsonl');
      fs.writeFileSync(liveTp, JSON.stringify({ role: 'assistant', text: '活跃共享词 SHARED_TOKEN' }));

      const store = createMemoryStore();
      store.addProject({ id: 'p1', name: 'proj', path: dir, createdAt: 1000 });
      const sessions: SessionInfo[] = [];

      const addTaskWithTp = (id: string, phase: Task['phase'], tp: string, ts: number, agent: Task['agent'] = 'fake', nativeId: string | null = null) => {
        store.addTask({
          id,
          projectId: 'p1',
          title: `任务 ${id}`,
          prompt: '',
          titleAuto: false,
          color: '#6ea8fe',
          agent,
          sessionId: `s-${id}`,
          createdAt: ts,
          phase,
          phaseSince: ts,
          lastActiveAt: ts,
        });
        sessions.push({
          id: `s-${id}`,
          taskId: id,
          agent,
          status: phase === 'archived' ? 'exited' : 'idle',
          statusSince: ts,
          startedAt: ts,
          exitCode: null,
          nativeSessionId: nativeId,
          transcriptPath: tp,
          cols: 120,
          rows: 36,
        });
      };

      addTaskWithTp('long-task', 'active', longTp, 5000);
      addTaskWithTp('live-1', 'active', liveTp, 4000);
      addTaskWithTp('live-2', 'active', liveTp, 3000);
      addTaskWithTp('arch-1', 'archived', archTp, 1000);
      addTaskWithTp('agy-stale', 'active', path.join(dir, 'does-not-exist.jsonl'), 2000, 'agy', agyConvId);

      const searcher = createTaskSearcher({ store, sessions: { list: () => sessions } as unknown as SessionManager });

      // Full-stream SQLite indexer now covers early, middle, AND late markers without dropping mid-conversation turns.
      expect((await searcher.search('EARLY_MARKER_001')).hits.map((h) => h.taskId)).toEqual(['long-task']);
      expect((await searcher.search('MIDDLE_OMITTED_777')).hits.map((h) => h.taskId)).toEqual(['long-task']);
      expect((await searcher.search('LATE_MARKER_999')).hits.map((h) => h.taskId)).toEqual(['long-task']);

      // When a transcript genuinely exceeds the extracted text cap, missing middle turns still honestly report truncated: true.
      const cappedSearcher = createTaskSearcher({
        store,
        sessions: { list: () => sessions } as unknown as SessionManager,
        maxExtractedChars: 96_000,
      });
      expect((await cappedSearcher.search('EARLY_MARKER_001')).hits.map((h) => h.taskId)).toEqual(['long-task']);
      expect((await cappedSearcher.search('LATE_MARKER_999')).hits.map((h) => h.taskId)).toEqual(['long-task']);
      const missedMiddle = await cappedSearcher.search('MIDDLE_OMITTED_777');
      expect(missedMiddle.hits).toHaveLength(0);
      expect(missedMiddle.truncated).toBe(true);
      cappedSearcher.close();

      // Stale agy transcriptPath falls back cleanly to nativeSessionId transcript.
      const agyRes = await searcher.search('AGY_FALLBACK_TOKEN');
      expect(agyRes.hits.map((h) => h.taskId)).toEqual(['agy-stale']);

      // Hitting `limit` while unscanned tasks remain marks `truncated: true`.
      const capped = await searcher.search('SHARED_TOKEN', { limit: 2 });
      expect(capped.hits).toHaveLength(2);
      expect(capped.truncated).toBe(true);

      // Passing `scope: 'archived'` finds the archived task directly without being crowded out by active tasks.
      const archOnly = await searcher.search('SHARED_TOKEN', { scope: 'archived', limit: 2 });
      expect(archOnly.hits.map((h) => h.taskId)).toEqual(['arch-1']);
      expect(archOnly.truncated).toBe(false);

      // Aborted signal stops immediately and reports truncated: true.
      const ac = new AbortController();
      ac.abort();
      const aborted = await searcher.search('SHARED_TOKEN', { signal: ac.signal });
      expect(aborted.hits).toHaveLength(0);
      expect(aborted.truncated).toBe(true);

      searcher.close();
    } finally {
      if (prevAgyDir === undefined) delete process.env.AGY_CONFIG_DIR;
      else process.env.AGY_CONFIG_DIR = prevAgyDir;
    }
  });

  it('persists SQLite FTS5 index across restarts, updates incrementally on file edits, and honors project/agent/nativeId filters', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-tsearch-persist-'));
    tempDirs.push(dir);
    const stateDir = path.join(dir, 'state');
    const tpA = path.join(dir, 'a.jsonl');
    const tpB = path.join(dir, 'b.jsonl');
    fs.writeFileSync(tpA, JSON.stringify({ role: 'assistant', text: '首次索引内容 PERSIST_ALPHA_KEY 与登录校验' }));
    fs.writeFileSync(tpB, JSON.stringify({ role: 'assistant', text: '第二个项目的 PERSIST_ALPHA_KEY 讨论' }));

    const store = createMemoryStore();
    store.addProject({ id: 'pa', name: 'BoBoXiaoDui', path: path.join(dir, 'bobo'), createdAt: 1000 });
    store.addProject({ id: 'pb', name: 'OtherGame', path: path.join(dir, 'other'), createdAt: 1000 });
    store.addTask({
      id: 'ta', projectId: 'pa', title: '任务A', prompt: '', titleAuto: false, color: '#6ea8fe',
      agent: 'claude', sessionId: 'sa', createdAt: 1000, phase: 'archived', phaseSince: 1000, lastActiveAt: 2000,
    });
    store.addTask({
      id: 'tb', projectId: 'pb', title: '任务B', prompt: '', titleAuto: false, color: '#6ea8fe',
      agent: 'codex', sessionId: 'sb', createdAt: 1000, phase: 'archived', phaseSince: 1000, lastActiveAt: 3000,
    });
    const sessions: SessionInfo[] = [
      {
        id: 'sa', taskId: 'ta', agent: 'fake', status: 'exited', statusSince: 2000, startedAt: 1000,
        exitCode: 0, nativeSessionId: 'native-uuid-aaaa-1111', transcriptPath: tpA, cols: 120, rows: 36,
      },
      {
        id: 'sb', taskId: 'tb', agent: 'fake', status: 'exited', statusSince: 3000, startedAt: 1000,
        exitCode: 0, nativeSessionId: 'native-uuid-bbbb-2222', transcriptPath: tpB, cols: 120, rows: 36,
      },
    ];
    const fakeMgr = { list: () => sessions } as unknown as SessionManager;

    // 1. Cold build writes search-index.sqlite on disk.
    const s1 = createTaskSearcher({ store, sessions: fakeMgr, stateDir });
    const r1 = await s1.search('PERSIST_ALPHA_KEY');
    expect(r1.hits.map((h) => h.taskId)).toEqual(['tb', 'ta']);
    expect(r1.truncated).toBe(false);
    expect(fs.existsSync(path.join(stateDir, 'search-index.sqlite'))).toBe(true);
    s1.close();

    // 2. Restart with fresh searcher reads persisted SQLite index (even for 2-char CJK query "登录" and project: filter).
    const s2 = createTaskSearcher({ store, sessions: fakeMgr, stateDir });
    const r2 = await s2.search('project:boboxiao PERSIST_ALPHA_KEY');
    expect(r2.hits.map((h) => h.taskId)).toEqual(['ta']);
    expect(r2.truncated).toBe(false);

    const rShort = await s2.search('登录');
    expect(rShort.hits.map((h) => h.taskId)).toEqual(['ta']);

    // Native session ID counts as metadata match, so combining nativeSessionId + transcript term finds the task cleanly.
    const rNative = await s2.search('native-uuid-aaaa-1111 校验');
    expect(rNative.hits.map((h) => h.taskId)).toEqual(['ta']);

    // 3. Updating a live session transcript incrementally refreshes SQLite.
    sessions[0].status = 'working';
    fs.writeFileSync(tpA, JSON.stringify({ role: 'assistant', text: '增量更新后的 NEW_TURN_TOKEN_888 与表情 😀a 标记' }));
    const rUpdated = await s2.search('NEW_TURN_TOKEN_888');
    expect(rUpdated.hits.map((h) => h.taskId)).toEqual(['ta']);

    // 4. Surrogate-pair query (`😀a` has UTF-16 length 3 but only 2 Unicode code points) falls back cleanly to instr().
    const rEmoji = await s2.search('😀a');
    expect(rEmoji.hits.map((h) => h.taskId)).toEqual(['ta']);

    // 5. Archived + exited session file edits & deletions refresh cleanly via background sync (no stale ghost hits).
    sessions[0].status = 'exited';
    fs.writeFileSync(tpA, JSON.stringify({ role: 'assistant', text: '归档后刷新 ARCHIVED_FRESH_999' }));
    await s2.syncNow();
    expect((await s2.search('ARCHIVED_FRESH_999')).hits.map((h) => h.taskId)).toEqual(['ta']);
    expect((await s2.search('NEW_TURN_TOKEN_888')).hits).toHaveLength(0);

    fs.rmSync(tpA, { force: true });
    await s2.syncNow();
    expect((await s2.search('ARCHIVED_FRESH_999')).hits).toHaveLength(0);

    // 6. Mobile searching `[本机路径]` post-sanitization still finds scrubbed transcripts,
    //    AND unquoted spaced filenames (e.g. `C:\Example\my draft.txt`) never leak tail tokens into match or snippet.
    const secretPath = process.platform === 'win32' ? 'C:\\PrivateSecret\\nested\\config.yaml' : '/Users/bob/PrivateSecret/nested/config.yaml';
    const spacedFile = process.platform === 'win32' ? 'C:\\Example\\my draft.txt' : '/Users/bob/Example/my draft.txt';
    fs.writeFileSync(tpB, JSON.stringify({ role: 'assistant', text: `检查 ${secretPath} 和 ${spacedFile} 的校验逻辑` }));
    await s2.syncNow();
    const mobScrubber = createMobileScrubber(dir, [], { includeGenericAbsPaths: true });
    const rPlaceholder = await s2.search('[本机路径]', { includeLocalPaths: false, sanitize: mobScrubber });
    expect(rPlaceholder.hits.map((h) => h.taskId)).toEqual(['tb']);
    expect((await s2.search('draft.txt', { includeLocalPaths: false, sanitize: mobScrubber })).hits).toHaveLength(0);
    const rNeighbor = await s2.search('校验逻辑', { includeLocalPaths: false, sanitize: mobScrubber });
    expect(rNeighbor.hits.map((h) => h.taskId)).toEqual(['tb']);
    expect(rNeighbor.hits[0].snippet).not.toContain('draft.txt');

    // 7. A slow/timed-out live-session refresh never drops already-indexed hits in other sessions.
    sessions[0].status = 'working';
    fs.writeFileSync(tpA, JSON.stringify({ role: 'assistant', text: '活跃大文件更新 ' + '填充内容 '.repeat(25_000) }));
    const rBudget = await s2.search('校验逻辑', { timeBudgetMs: 1 });
    expect(rBudget.hits.map((h) => h.taskId)).toEqual(['tb']);

    // 8. Closed searcher never throws on subsequent searches.
    s2.close();
    const rClosed = await s2.search('PERSIST_ALPHA_KEY');
    expect(rClosed.hits).toHaveLength(0);
    expect(rClosed.truncated).toBe(true);
  });
});
