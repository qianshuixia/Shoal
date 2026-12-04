import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { Card, SessionInfo, SessionStreamState, Task } from '../shared/protocol.ts';
import { dedupeLiveThinking } from '../shared/ptyLive.ts';
import {
  buildStreamBlocks,
  buildStreamData,
  composeLiveTail,
  createStreamWatcher,
  dedupeLiveAnswer,
  extractPtyLiveFromLines,
  extractPtyPromptDraft,
  extractPtyPromptState,
  extractTodosFromToolCall,
  parsePtySubagentLine,
  parseStreamBlocks,
  parseStreamData,
} from './stream.ts';

const dirs: string[] = [];
afterEach(() => vi.unstubAllEnvs());
afterAll(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

const jl = (...objs: unknown[]) => objs.map(o => JSON.stringify(o)).join('\n');

function childTranscriptFixture(configDir: string, id: string): string {
  vi.stubEnv('AGY_CONFIG_DIR', configDir);
  const logs = path.join(configDir, 'brain', id, '.system_generated', 'logs');
  fs.mkdirSync(logs, { recursive: true });
  return path.join(logs, 'transcript.jsonl');
}

describe('parseStreamBlocks', () => {
  it('only loads child transcripts from the controlled log directory and leaves ambiguous spawns unbound', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-child-scope-'));
    dirs.push(dir);
    vi.stubEnv('AGY_CONFIG_DIR', dir);
    const parent = path.join(dir, 'parent.jsonl');
    const outside = path.join(dir, 'unrelated.jsonl');
    const childId = '5970289e-205d-4a4d-8ec8-4450292bf024';
    fs.writeFileSync(outside, jl({ type: 'PLANNER_RESPONSE', content: 'Unrelated fixture' }));
    const result = { type: 'GENERIC', status: 'DONE', step_index: 2, content: 'Created the following subagent:\n' + JSON.stringify({ conversationId: childId }) };
    const launch = (id: string) => ({ id, name: 'invoke_subagent', args: { Role: id } });
    const started = { type: 'PLANNER_RESPONSE', step_index: 1, tool_calls: [launch('first'), launch('second')] };
    fs.writeFileSync(parent, jl(started, result) + '\n');
    const task: Task = { id: 'parent', projectId: 'p', title: 'parent', prompt: 'start', titleAuto: false,
      color: '#fff', agent: 'agy', sessionId: 's-parent', createdAt: 1, phase: 'active', phaseSince: 1 };
    const session: SessionInfo = { id: 's-parent', taskId: task.id, agent: 'agy', nativeSessionId: null, status: 'working',
      statusSince: 1, startedAt: 1, cols: 100, rows: 30, exitCode: null, transcriptPath: parent };
    expect(buildStreamData({ task, session, cards: [] }).subagents.map(sub => sub.id)).not.toContain(childId);
    fs.writeFileSync(parent, jl(started, { ...result, tool_call_id: 'first' }) + '\n');
    const watcher = createStreamWatcher({ getSession: () => session, getTask: () => task, getCards: () => [],
      getActivity: () => null, getPromptWait: () => null });
    try {
      watcher.onSubagentHook(session.id, 'PreInvocation', { conversationId: childId, transcriptPath: outside });
      const built = buildStreamData({ task, session, cards: [] });
      expect(built.subagents).toContainEqual(expect.objectContaining({ id: childId, name: 'first' }));
      expect(built.subagentFiles).toEqual([]);
      expect(watcher.knowsSubagent(session.id, childId)).toBe(true);
      session.status = 'exited';
      watcher.onSessionChange(session);
      expect(watcher.knowsSubagent(session.id, childId)).toBe(false);
    } finally {
      watcher.close();
    }
  });

  it('refreshes a full card window in timeline order and shows failed inputs without a transcript', async () => {
    const task: Task = { id: 'cards', projectId: 'p', title: 'cards', prompt: 'start', titleAuto: false,
      color: '#fff', agent: 'fake', sessionId: 'card-session', createdAt: 1, phase: 'active', phaseSince: 1 };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-card-window-'));
    dirs.push(dir);
    const tp = path.join(dir, 'parent.jsonl');
    fs.writeFileSync(tp, jl({ role: 'user', text: 'first', at: 10 }, { role: 'assistant', text: 'last', at: 100 }) + '\n');
    const session: SessionInfo = { id: 'card-session', taskId: task.id, agent: 'fake', nativeSessionId: null,
      status: 'idle', statusSince: 1, startedAt: 1, cols: 100, rows: 30, exitCode: null, transcriptPath: tp };
    const cards: Card[] = Array.from({ length: 20 }, (_, index) => ({ id: `card-${index}`, kind: 'forward', taskId: task.id,
      sessionId: session.id, createdAt: 20 + index, body: `note-${index}` }));
    const sent: string[] = [];
    const watcher = createStreamWatcher({ getSession: () => session, getTask: () => task, getCards: () => cards,
      getActivity: () => null, getPromptWait: () => null });
    try {
      watcher.watch({ readyState: 1, send: frame => sent.push(frame) }, session.id);
      expect(JSON.parse(sent[0]).state.blocks.map((block: { kind: string }) => block.kind)).toEqual(['user', ...Array(20).fill('card'), 'assistant']);
      cards.push({ ...cards.shift()!, id: 'replacement', createdAt: 50 });
      watcher.onActivity(session.id);
      expect(sent).toHaveLength(2);
      expect(JSON.parse(sent[1]).state.blocks.at(-2).card.id).toBe('replacement');
    } finally {
      watcher.close();
    }
    const missing = buildStreamData({ task, session: { ...session, transcriptPath: undefined }, cards: [], pendingInputs: [
      { id: 'failed', text: 'failed to write', at: 1, state: 'failed', reason: 'write-error' },
      { id: 'interrupted', text: 'verify in terminal', at: 2, state: 'uncertain', reason: 'interrupted' },
    ] });
    expect(missing.blocks.slice(-2)).toMatchObject([{ pendingId: 'failed', pending: 'failed', pendingReason: 'write-error' },
      { pendingId: 'interrupted', pending: 'uncertain', pendingReason: 'interrupted' }]);
  });

  it('agy: parses USER_INPUT, PLANNER_RESPONSE thinking + tools + narration, ignores GENERIC RUNNING and finishes tools per GENERIC DONE', () => {
    const raw = jl(
      {
        step_index: 0,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        created_at: '2026-11-24T01:50:00.000Z',
        content: '<USER_REQUEST>\n帮我检查环境\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-11-25T12:17:25+08:00.\n</ADDITIONAL_METADATA>',
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-24T01:50:02.000Z',
        model: 'gemini-4-neon-xhigh',
        thinking: 'Let me run uname and check macOS.',
        content: '好，我就跑一下，看看环境到底是什么情况。',
        tool_calls: [
          {
            name: 'default_api:run_command',
            args: { CommandLine: '"uname -a"', toolSummary: '"确认执行环境是不是 macOS"' },
          },
          {
            name: 'default_api:read_file',
            args: { Path: '"G:/Workspace/app/src/index.ts"' },
          },
        ],
      },
      // Real agy 1.5.x emits GENERIC RUNNING before DONE — must NOT mark tools done yet!
      { step_index: 2, type: 'GENERIC', status: 'RUNNING', created_at: '2026-11-24T01:50:02.500Z' },
    );

    const mid = parseStreamBlocks('agy', raw, 'agy1');
    const midStep = mid[1];
    expect(midStep.kind).toBe('step');
    if (midStep.kind === 'step') {
      expect(midStep.active).toBe(true);
      expect(midStep.tools.map(t => t.status)).toEqual(['running', 'running']);
    }

    // Now first tool completes DONE, second tool still running.
    const raw2 = raw + '\n' + jl(
      { step_index: 2, type: 'GENERIC', status: 'DONE', created_at: '2026-11-24T01:50:03.000Z' },
    );
    const partial = parseStreamBlocks('agy', raw2, 'agy1');
    if (partial[1].kind === 'step') {
      expect(partial[1].active).toBe(true);
      expect(partial[1].tools.map(t => t.status)).toEqual(['done', 'running']);
    }

    // Second tool completes DONE + final PLANNER_RESPONSE arrives.
    const raw3 = raw2 + '\n' + jl(
      { step_index: 3, type: 'GENERIC', status: 'DONE', created_at: '2026-11-24T01:50:04.000Z' },
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-24T01:50:06.000Z',
        model: 'gemini-4-neon-xhigh',
        thinking: 'Everything verified, write concise answer.',
        content: '### 结论\n\n环境正常。\n\n```ts\nexport const ok = true;\n```',
        tool_calls: [],
      },
    );

    const blocks = parseStreamBlocks('agy', raw3, 'agy1');
    expect(blocks.map(b => b.kind)).toEqual(['user', 'step', 'assistant', 'step', 'assistant']);
    // Stable step_index-based IDs across updates prevent React remount / animation replay.
    expect(blocks[0].id).toBe('agy1-agy-u-0');
    expect(blocks[0].kind === 'user' ? blocks[0].text : '').toBe('帮我检查环境');
    expect(blocks[1].id).toBe('agy1-agy-step-1');
    expect(blocks[2].id).toBe('agy1-agy-a-1');
    if (blocks[1].kind === 'step') {
      expect(blocks[1].active).toBe(false);
      expect(blocks[1].tools.map(t => t.status)).toEqual(['done', 'done']);
      expect(blocks[1].tools[1]).toMatchObject({ summary: '读取 index.ts', files: ['G:/Workspace/app/src/index.ts'] });
    }
  });

  it('claude: extracts thinking, tool_use, tool_result error/done status, and merges consecutive assistant texts', () => {
    const raw = jl(
      { type: 'user', timestamp: '2026-11-24T01:00:00.000Z', message: { content: '修一下登录' } },
      {
        type: 'assistant',
        timestamp: '2026-11-24T01:00:03.000Z',
        message: {
          model: 'claude-sonnet-4-6',
          content: [
            { type: 'thinking', thinking: 'Inspect auth.ts first.' },
            { type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: '/repo/auth.ts' } },
            { type: 'tool_use', id: 'tu_2', name: 'Bash', input: { command: 'npm test', description: '运行测试' } },
          ],
        },
      },
      {
        type: 'user',
        timestamp: '2026-11-24T01:00:05.000Z',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' },
            { type: 'tool_result', tool_use_id: 'tu_2', is_error: true, content: 'failed' },
          ],
        },
      },
      {
        type: 'assistant',
        timestamp: '2026-11-24T01:00:07.000Z',
        message: { content: [{ type: 'text', text: '发现问题了。' }] },
      },
    );

    const blocks = parseStreamBlocks('claude', raw, 'cl1');
    expect(blocks.map(b => b.kind)).toEqual(['user', 'step', 'assistant']);
    const step = blocks[1];
    if (step.kind === 'step') {
      expect(step.active).toBe(false);
      expect(step.thinking).toBe('Inspect auth.ts first.');
      expect(step.thinkingSec).toBe(3);
      expect(step.tools.map(t => [t.summary, t.status])).toEqual([
        ['读取 auth.ts', 'done'],
        ['运行测试', 'error'],
      ]);
    }
  });

  it('codex: pairs reasoning summary with function_call and marks done on function_call_output', () => {
    const raw = jl(
      { type: 'response_item', timestamp: '2026-11-24T01:00:00Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '看看配置' }] } },
      { type: 'response_item', timestamp: '2026-11-24T01:00:02Z', payload: { type: 'reasoning', summary: [{ text: 'Checking package.json' }] } },
      { type: 'response_item', timestamp: '2026-11-24T01:00:02Z', payload: { type: 'function_call', call_id: 'c1', name: 'exec_command', arguments: '{"cmd":"cat package.json"}' } },
      { type: 'response_item', timestamp: '2026-11-24T01:00:03Z', payload: { type: 'function_call_output', call_id: 'c1', output: '{}' } },
      { type: 'response_item', timestamp: '2026-11-24T01:00:05Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '配置正常。' }] } },
    );

    const blocks = parseStreamBlocks('codex', raw, 'cx1');
    expect(blocks.map(b => b.kind)).toEqual(['user', 'step', 'assistant']);
    const step = blocks[1];
    if (step.kind === 'step') {
      expect(step.thinking).toBe('Checking package.json');
      expect(step.active).toBe(false);
      expect(step.tools[0]).toMatchObject({ name: 'exec_command', status: 'done' });
    }
  });
});

describe('PTY live extraction & deduplication (agy 1.5.15+ regression guards)', () => {
  it('never leaks agy 1.5.15 Working spinner, Tip/Use /settings, stats header, or tool summary into answerText', () => {
    const lines = [
      { startRow: 0, text: '41.1s in | 5.2k out | 2.8k thinking', muted: true },
      { startRow: 1, text: '● 批量读取: H:\\h5-game\\src (ctrl+o to expand)', muted: false },
      { startRow: 2, text: '  先完成两份代码的差异比对。', muted: false },
      { startRow: 3, text: '83.6s in | 4.5k out | 2.2k thinking', muted: true },
      { startRow: 4, text: '● mcp-fast-tools:fastSearch(读取背景信息) (ctrl+o to expand)', muted: false },
      { startRow: 5, text: '⠼ Working...', muted: true },
      { startRow: 6, text: '  Tip: Use /settings to configure your environment.', muted: true },
      { startRow: 7, text: '  Use /settings to configure your environment.', muted: true },
      { startRow: 8, text: '────────────────────────────────────────────────────────────', muted: true },
      { startRow: 9, text: '>', muted: false },
      { startRow: 10, text: '────────────────────────────────────────────────────────────', muted: true },
      { startRow: 11, text: 'esc to cancel                       auto · Gemini 4 Neon · xhigh', muted: true },
    ];
    const ext = extractPtyLiveFromLines('agy', lines);
    expect(ext.answerText).toBeUndefined();
    expect(ext.thinkingText).toBeUndefined();
    expect(ext.spinnerText).toBe('Working...');
  });

  it('routes dim/muted live lines into thinkingText and bright lines into answerText, and ignores alternate screen', () => {
    const lines = [
      { startRow: 0, text: '83.6s in | 4.5k out | 2.2k thinking', muted: true },
      { startRow: 1, text: '● mcp-fast-tools:fastSearch(查询) (ctrl+o to expand)', muted: false },
      { startRow: 2, text: '  2. The scene file uses a text node for age verification.', muted: true },
      { startRow: 3, text: '⠋ Working...', muted: true },
      { startRow: 4, text: '  Tip: Use /settings to configure your environment.', muted: true },
    ];
    const ext = extractPtyLiveFromLines('agy', lines);
    expect(ext.thinkingText).toBe('2. The scene file uses a text node for age verification.');
    expect(ext.answerText).toBeUndefined();

    // Alternate screen (interactive picker / question form) must never be scraped.
    expect(extractPtyLiveFromLines('agy', lines, undefined, true)).toEqual({});
  });

  it('extracts bright agy streaming response cleanly without chrome', () => {
    const lines = [
      { startRow: 0, text: '────────────────────────────────────────────────────────────', muted: true },
      { startRow: 1, text: '> 帮我列 3 条', muted: false },
      { startRow: 2, text: '▸ Thought for 5s', muted: true },
      { startRow: 3, text: '  1. 第一条检查结果', muted: false },
      { startRow: 4, text: '  2. 第二条正在流式输出', muted: false },
      { startRow: 5, text: '⣻  Checking the remaining registry entries for backlight...', muted: true },
      { startRow: 6, text: '└ Tip: Use /help to see all commands.', muted: true },
      { startRow: 7, text: '────────────────────────────────────────────────────────────', muted: true },
      { startRow: 8, text: '>', muted: false },
      { startRow: 9, text: 'esc to cancel                               Gemini 4 Carbon · medium', muted: true },
    ];
    const ext = extractPtyLiveFromLines('agy', lines, '帮我列 3 条');
    expect(ext.thinkingText).toBe('Checking the remaining registry entries for backlight...');
    expect(ext.answerText).toBe('1. 第一条检查结果\n2. 第二条正在流式输出');
  });

  it('deduplicates committed Markdown answers and prevents repeating previous-step thinking in live tail', () => {
    const blocks = [
      { id: 'u1', kind: 'user' as const, text: 'hi' },
      {
        id: 'st1',
        kind: 'step' as const,
        thinking: 'The analysis of LoadingSceneController.dll revealed distinct differences.',
        tools: [],
      },
      { id: 'a1', kind: 'assistant' as const, text: '### 结论\n\n1. **第一条检查结果**\n2. `第二条`正在流式输出完成' },
    ];
    expect(dedupeLiveAnswer('结论\n1. 第一条检查结果\n2. 第二条正在流式输出', blocks)).toBeUndefined();
    expect(dedupeLiveAnswer('结论', blocks)).toBeUndefined();
    expect(dedupeLiveAnswer('全新的第三轮回复内容在这里', blocks)).toBe('全新的第三轮回复内容在这里');

    // Stale thinking snippet matching previous step must be suppressed.
    expect(dedupeLiveThinking('The analysis of LoadingSceneController.dll revealed distinct differences.', blocks)).toBeUndefined();
    expect(dedupeLiveThinking('Inspecting the remaining anti-addiction checks now.', blocks)).toBe('Inspecting the remaining anti-addiction checks now.');

    // Short previous reply ("好的") must NOT suppress a longer new reply starting with "好的，...".
    const shortBlocks = [{ id: 'a0', kind: 'assistant' as const, text: '好的' }];
    expect(dedupeLiveAnswer('好的，我现在开始逐项检查配置文件。', shortBlocks)).toBe('好的，我现在开始逐项检查配置文件。');

    // Strips leading lines already committed earlier in the turn, preserving ONLY brand-new streamed lines.
    const multiStepBlocks = [
      { id: 'a1', kind: 'assistant' as const, text: '先精读防沉迷相关源码与测试契约。' },
      { id: 'a2', kind: 'assistant' as const, text: '开始批量落地阶段一修改。' },
    ];
    expect(
      dedupeLiveAnswer('先精读防沉迷相关源码与测试契约。\n开始批量落地阶段一修改。\n最新流式生成的总结内容在这里。', multiStepBlocks),
    ).toBe('最新流式生成的总结内容在这里。');
  });

  it('strips bare braille spinner char and wrapped user prompt continuations', () => {
    const lines = [
      { startRow: 0, text: '> 第一行用户长提问内容在这里', muted: false },
      { startRow: 1, text: '  第二行用户提问续行内容在这里', muted: false },
      { startRow: 2, text: '  全新生成的助手正文', muted: false },
      { startRow: 3, text: '⣯', muted: true },
    ];
    const ext = extractPtyLiveFromLines('agy', lines, '第一行用户长提问内容在这里\n第二行用户提问续行内容在这里');
    expect(ext.answerText).toBe('全新生成的助手正文');
  });

  it('extracts live thinking headline past agy bottom todolist panel, promo banner, and wrapped footer', () => {
    const lines = [
      { startRow: 0, text: '  第 10 轮已返回，准备第 11 轮。', muted: false },
      { startRow: 1, text: '⣷  2/6 steps · Defined specifications for crossingcams.com SEO rules...', muted: true },
      { startRow: 2, text: '  ⎿  ✓ 核实已购域名与项目归档结构', muted: true },
      { startRow: 3, text: '     ✓ 归档前期调研资料到新项目目录', muted: true },
      { startRow: 4, text: '     ● 与哥飞 Agent 深度定死全站 SEO 规范', muted: false },
      { startRow: 5, text: '     ○ 撰写 PRD 与整站架构及内链方案', muted: true },
      { startRow: 6, text: ' ┃ Introducing Gemini 4 Neon', muted: false },
      { startRow: 7, text: ' ┃ esc to dismiss', muted: true },
      { startRow: 8, text: '────────────────────────────────────────────────────────────', muted: true },
      { startRow: 9, text: '> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)', muted: true },
      { startRow: 10, text: '────────────────────────────────────────────────────────────', muted: true },
      { startRow: 11, text: '? for shortcuts                                      auto · Gemini', muted: true },
      { startRow: 12, text: ' 4 Neon · high', muted: true },
    ];
    const ext = extractPtyLiveFromLines('agy', lines);
    expect(ext.thinkingText).toBe('Defined specifications for crossingcams.com SEO rules...');
    expect(ext.answerText).toBeUndefined();
  });

  it('extracts latest todo checklist across agy update_steps, claude TodoWrite, and codex update_plan', () => {
    const agyTodos = extractTodosFromToolCall('default_api:update_steps', {
      steps: JSON.stringify([
        { title: '核实已购域名', status: 'done' },
        { title: '哥飞 Agent 深度定稿', status: 'in_progress' },
        { title: '三方交叉评审', status: 'pending' },
      ]),
    });
    expect(agyTodos).toEqual([
      { title: '核实已购域名', status: 'done' },
      { title: '哥飞 Agent 深度定稿', status: 'in_progress' },
      { title: '三方交叉评审', status: 'pending' },
    ]);

    const claudeTodos = extractTodosFromToolCall('TodoWrite', {
      todos: [
        { content: 'Read files', status: 'completed' },
        { content: 'Fix bug', status: 'in_progress' },
      ],
    });
    expect(claudeTodos).toEqual([
      { title: 'Read files', status: 'done' },
      { title: 'Fix bug', status: 'in_progress' },
    ]);

    const codexTodos = extractTodosFromToolCall('update_plan', {
      plan: [{ step: 'Run tests', status: 'completed' }],
    });
    expect(codexTodos).toEqual([{ title: 'Run tests', status: 'done' }]);

    const parsed = parseStreamData('agy', jl({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      tool_calls: [{ name: 'update_steps', args: { steps: JSON.stringify([{ title: 'A', status: 'done' }, { title: 'B', status: 'in_progress' }]) } }],
    }));
    expect(parsed.todos).toEqual([
      { title: 'A', status: 'done' },
      { title: 'B', status: 'in_progress' },
    ]);
    if (parsed.blocks[0]?.kind === 'step') {
      expect(parsed.blocks[0].tools[0].summary).toBe('更新任务清单（已完成 1/2）');
    }
  });

  it('watches/unwatches cleanly on demand and suppresses redundant WS broadcasts when only live.updatedAt advances', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-stream-dedupe-'));
    dirs.push(dir);
    const tp = path.join(dir, 'fake.jsonl');
    fs.writeFileSync(tp, JSON.stringify({ role: 'user', text: '测试去重' }) + '\n');

    const task: Task = {
      id: 't1', projectId: 'p1', title: '去重', prompt: '测试去重', titleAuto: false,
      color: '#8baeda', agent: 'fake', sessionId: 's1', createdAt: 1000, phase: 'active', phaseSince: 1000,
    };
    const session: SessionInfo = {
      id: 's1', taskId: 't1', agent: 'fake', nativeSessionId: 'fake-s1', status: 'working',
      statusSince: 1000, startedAt: 1000, exitCode: null, cols: 100, rows: 30, transcriptPath: tp,
    };
    let clock = 2000;
    const watcher = createStreamWatcher({
      getSession: id => (id === 's1' ? session : undefined),
      getTask: id => (id === 't1' ? task : undefined),
      getCards: () => [],
      getActivity: () => null,
      getPromptWait: () => null,
      now: () => (clock += 100),
    });

    const sent: string[] = [];
    const client = { readyState: 1, send: (d: string) => sent.push(d) };
    expect(watcher.watchedCount()).toBe(0);

    watcher.watch(client, 's1');
    expect(watcher.watchedCount()).toBe(1);
    expect(sent.length).toBe(1);

    // Repeated ticks with advancing clock but unchanged state must NOT rebroadcast!
    watcher.onActivity('s1');
    watcher.onSessionChange({ ...session, cols: 101 });
    watcher.onActivity('s1');
    expect(sent.length).toBe(1);

    // Once transcript updates and session stops, watcher emits clean settled state.
    fs.appendFileSync(tp, JSON.stringify({ role: 'assistant', text: '完成检查。' }) + '\n');
    session.status = 'needs_you';
    watcher.onSessionChange(session);
    const settled = JSON.parse(sent.at(-1)!);
    expect(settled.state.live).toBeNull();
    expect(settled.state.blocks.at(-1)).toMatchObject({ kind: 'assistant', text: '完成检查。' });

    watcher.unwatchClient(client);
    expect(watcher.watchedCount()).toBe(0);
    watcher.close();
  });

  it('builds preparing tail before any PTY or activity signal arrives', () => {
    const session: SessionInfo = {
      id: 's1', taskId: 't1', agent: 'agy', nativeSessionId: null, status: 'working',
      statusSince: 1000, startedAt: 1000, exitCode: null, cols: 120, rows: 36,
    };
    const tail = composeLiveTail({ session, blocks: [], activity: null, ptyExtract: null, now: 1500 });
    expect(tail).toMatchObject({ phase: 'preparing', startedAt: 1000 });
    expect(buildStreamBlocks({
      task: { id: 't1', projectId: 'p1', title: 'T', prompt: '你好', titleAuto: false, color: '#fff', agent: 'agy', sessionId: 's1', createdAt: 900, phase: 'active', phaseSince: 900 },
      session,
      cards: [],
    })).toHaveLength(1);
  });

  it('prefers agy transcript_full.jsonl over truncated compact transcript.jsonl in buildStreamBlocks', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-stream-full-'));
    dirs.push(dir);
    const compact = path.join(dir, 'transcript.jsonl');
    const full = path.join(dir, 'transcript_full.jsonl');
    fs.writeFileSync(compact, jl({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: '| 检查项 | 结果 |\n| --- | --- |\n| 类型检查 | <truncated 929 bytes> |',
    }) + '\n');
    fs.writeFileSync(full, jl({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: '| 检查项 | 结果 |\n| --- | --- |\n| 类型检查 | 通过（零错误） |',
    }) + '\n');

    const blocks = buildStreamBlocks({
      task: { id: 't1', projectId: 'p1', title: '完整日志', prompt: '测试', titleAuto: false, color: '#fff', agent: 'agy', sessionId: 's1', createdAt: 900, phase: 'active', phaseSince: 900 },
      session: {
        id: 's1', taskId: 't1', agent: 'agy', nativeSessionId: null, status: 'needs_you',
        statusSince: 1000, startedAt: 1000, exitCode: null, cols: 120, rows: 36, transcriptPath: compact,
      },
      cards: [],
    });
    const assistant = blocks.find(b => b.kind === 'assistant');
    expect(assistant && assistant.kind === 'assistant' ? assistant.text : '').toContain('通过（零错误）');
    expect(assistant && assistant.kind === 'assistant' ? assistant.text : '').not.toContain('truncated');
  });

  it('dedupes wrapped short trailing fragments (e.g. "评审结论。") and extracts live PTY subagent footer bars', () => {
    const blocks = [
      { id: 'a1', kind: 'assistant' as const, text: '已同步补齐雷霆天罚破绽值（4 段共 28 点），正在等待回归测试与 `gemini-reviewer` 评审结论。' },
      { id: 'a2', kind: 'assistant' as const, text: '核心回归 5 项全过（`selftest` / `stage` / `numbers` / `fx1` / `rage_ult` 全部退出码 0），正在等待 `gemini-reviewer` 评审结论。' },
    ];
    // Wrapped across two terminal rows where the second row is only 5 chars ("评审结论。") — must NOT leak!
    expect(
      dedupeLiveAnswer(
        '已同步补齐雷霆天罚破绽值（4 段共 28 点），正在等待回归测试与 gemini-reviewer 评审结论。\n核心回归 5 项全过（selftest / stage / numbers / fx1 / rage_ult 全部退出码 0），正在等待 gemini-reviewer\n评审结论。',
        blocks,
      ),
    ).toBeUndefined();
    // Genuine new text appended after the wrapped committed block is preserved cleanly.
    expect(
      dedupeLiveAnswer(
        '核心回归 5 项全过（selftest / stage / numbers / fx1 / rage_ult 全部退出码 0），正在等待 gemini-reviewer\n评审结论。\n独立评审查出 1 处 P1 问题。',
        blocks,
      ),
    ).toBe('独立评审查出 1 处 P1 问题。');

    const parsedBar = parsePtySubagentLine(
      '● Agent(gemini-reviewer: E-⑧ 首领破绽节奏只读评审员) · Gemini 4 Neon   The inconsistent break dama... · 3m48s',
    );
    expect(parsedBar).toEqual({
      kind: 'subagent',
      name: 'gemini-reviewer',
      role: 'E-⑧ 首领破绽节奏只读评审员',
      model: 'Gemini 4 Neon',
      summary: 'The inconsistent break dama...',
      elapsedText: '3m48s',
      status: 'running',
    });
    // In-body tool call line with `(ctrl+o to expand)` must NOT be misclassified as a footer bar.
    expect(
      parsePtySubagentLine('● Agent(gemini-reviewer: 评审)(你是评审员...) (ctrl+o to expand)'),
    ).toBeNull();

    const lines = [
      { startRow: 0, text: '● Agent(gemini-reviewer: E-⑧ 首领破绽节奏只读评审员)(你是《千骑卷》...) (ctrl+o to expand)', muted: false },
      { startRow: 1, text: '  核心回归 5 项全过（selftest / stage / numbers / fx1 / rage_ult 全部退出码 0），正在等待 gemini-reviewer', muted: false },
      { startRow: 2, text: '  评审结论。', muted: false },
      { startRow: 3, text: '────────────────────────────────────────────────────────────', muted: true },
      { startRow: 4, text: '>', muted: false },
      { startRow: 5, text: '────────────────────────────────────────────────────────────', muted: true },
      { startRow: 6, text: '● Agent(gemini-reviewer: E-⑧ 首领破绽节奏只读评审员) · Gemini 4 Neon   The inconsistent break dama... · 3m48s', muted: false },
    ];
    const ext = extractPtyLiveFromLines('agy', lines);
    expect(ext.subagents).toHaveLength(1);
    expect(ext.subagents?.[0]).toMatchObject({ name: 'gemini-reviewer', model: 'Gemini 4 Neon', elapsedText: '3m48s' });
    const live = composeLiveTail({
      session: {
        id: 's1', taskId: 't1', agent: 'agy', nativeSessionId: null, status: 'working',
        statusSince: 1000, startedAt: 1000, exitCode: null, cols: 120, rows: 36,
      },
      blocks,
      activity: null,
      ptyExtract: ext,
      now: 5000,
    });
    expect(live?.phase).toBe('subagent');
    expect(live?.answerText).toBeUndefined();
  });

  it('tracks agy invoke_subagent / swarm / send_message, child transcript tail, live hooks, claude Agent, and codex spawn_agent', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-stream-sub-'));
    dirs.push(dir);
    const parentTp = path.join(dir, 'transcript_full.jsonl');
    const subId = '8ba43544-b08f-42ae-8463-a1c02d1dd830';
    const childTp = childTranscriptFixture(dir, subId);
    fs.writeFileSync(childTp, jl(
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-25T13:13:20.000Z',
        model: 'gemini-4-neon-high',
        thinking: 'Checking break_dmg propagation in boss.gd and skills_db.gd.',
        tool_calls: [{ name: 'default_api:read_file', args: { Path: '"G:/game/boss.gd"' } }],
      },
    ) + '\n');
    const childUri = `file:///${childTp.replaceAll('\\', '/')}`;
    fs.writeFileSync(parentTp, jl(
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-11-25T13:13:00.000Z', content: '评审破绽优化' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-25T13:13:10.000Z',
        model: 'gemini-4-neon-high',
        tool_calls: [{ name: 'invoke_subagent', args: { TypeName: '"gemini-reviewer"', Role: '"破绽只读评审"', Model: '"inherit"' } }],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-11-25T13:13:15.000Z',
        content: `Created the following subagent:\n{\n  "conversationId": "${subId}",\n  "logAbsoluteUri": "${childUri}"\n}`,
      },
    ) + '\n');

    const task: Task = {
      id: 't-sub', projectId: 'p1', title: '子代理', prompt: '评审破绽优化', titleAuto: false,
      color: '#8baeda', agent: 'agy', sessionId: 's-sub', createdAt: 1000, phase: 'active', phaseSince: 1000,
    };
    const session: SessionInfo = {
      id: 's-sub', taskId: 't-sub', agent: 'agy', nativeSessionId: 'dc0a34fd-5bdc-4425-9a30-cdd451d1b7a2',
      status: 'working', statusSince: 1000, startedAt: 1000, exitCode: null, cols: 120, rows: 36, transcriptPath: parentTp,
    };

    const builtRunning = buildStreamData({ task, session, cards: [] });
    expect(builtRunning.subagents).toHaveLength(1);
    expect(builtRunning.subagents[0]).toMatchObject({
      id: subId,
      kind: 'subagent',
      name: 'gemini-reviewer',
      role: '破绽只读评审',
      model: 'gemini-4-neon-high',
      status: 'running',
      files: ['G:/game/boss.gd'],
    });
    expect(builtRunning.subagents[0].recentSteps?.[0]?.summary).toContain('boss.gd');
    const stepBlock = builtRunning.blocks.find(b => b.kind === 'step');
    expect(stepBlock?.kind === 'step' ? stepBlock.tools[0].subagentId : undefined).toBe(subId);

    // Live watcher reacts to subagent hooks immediately and settles when subagent replies.
    const watcher = createStreamWatcher({
      getSession: id => (id === 's-sub' ? session : undefined),
      getTask: id => (id === 't-sub' ? task : undefined),
      getCards: () => [],
      getActivity: () => null,
      getPromptWait: () => null,
    });
    const sent: string[] = [];
    const client = { readyState: 1, send: (d: string) => sent.push(d) };
    watcher.watch(client, 's-sub');
    expect(watcher.knowsSubagent('s-sub', subId)).toBe(true);

    watcher.onSubagentHook('s-sub', 'Stop', { conversationId: subId, fullyIdle: true, modelName: 'gemini-4-neon-high' });
    const afterHookStop = JSON.parse(sent.at(-1)!).state;
    expect(afterHookStop.subagents?.[0]?.status).toBe('done');

    // send_message revives subagent, then SYSTEM_MESSAGE closes it with reply summary.
    fs.appendFileSync(parentTp, jl(
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-25T13:19:00.000Z',
        tool_calls: [{ name: 'send_message', args: { Recipient: JSON.stringify(subId), Message: '"请复核"' } }],
      },
      {
        step_index: 4,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-11-25T13:20:00.000Z',
        content: `[Message] timestamp=2026-11-25T13:20:00Z sender=${subId} content=**VERDICT: PASS** 全部闭环`,
      },
    ) + '\n');
    const afterReply = buildStreamData({ task, session, cards: [] });
    expect(afterReply.subagents[0]).toMatchObject({ status: 'done', summary: 'VERDICT: PASS 全部闭环' });

    watcher.close();

    // Claude Agent tool_use -> tool_result
    const claudeParsed = parseStreamData('claude', jl(
      { type: 'user', timestamp: '2026-11-25T13:00:00Z', message: { content: '查代码' } },
      {
        type: 'assistant',
        timestamp: '2026-11-25T13:00:01Z',
        message: {
          model: 'claude-sonnet-4-6',
          content: [{ type: 'tool_use', id: 'tu-ag', name: 'Agent', input: { subagent_type: 'Explore', description: '检索鉴权路径' } }],
        },
      },
    ));
    expect(claudeParsed.subagents).toMatchObject([{ id: 'tu-ag', name: 'Explore', role: '检索鉴权路径', status: 'running' }]);

    // Codex spawn_agent -> output -> close_agent
    const codexParsed = parseStreamData('codex', jl(
      { type: 'response_item', timestamp: '2026-11-25T13:00:00Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '并行查' }] } },
      { type: 'response_item', timestamp: '2026-11-25T13:00:01Z', payload: { type: 'function_call', call_id: 'c-sp', name: 'spawn_agent', arguments: '{"agent_type":"explorer","nickname":"auth-scan","message":"scan auth"}' } },
      { type: 'response_item', timestamp: '2026-11-25T13:00:02Z', payload: { type: 'function_call_output', call_id: 'c-sp', output: '{"agent_id":"ag-99"}' } },
    ));
    expect(codexParsed.subagents).toMatchObject([{ id: 'c-sp', name: 'explorer', role: 'auth-scan', status: 'running' }]);
  });

  it('extracts active CLI prompt drafts cleanly across agy, claude, codex, and fake without false positives on placeholders or menus', () => {
    // agy empty framed box & muted placeholder
    expect(extractPtyPromptState('agy', [
      { startRow: 0, text: '────────────────────────────────────────────────────────────', muted: true },
      { startRow: 1, text: '>', muted: false },
      { startRow: 2, text: '────────────────────────────────────────────────────────────', muted: true },
      { startRow: 3, text: '? for shortcuts                      auto · Gemini 4 Neon · xhigh', muted: true },
    ])).toEqual({ found: true, draft: null });

    expect(extractPtyPromptState('agy', [
      { startRow: 0, text: '────────────────────────────────────────────────────────────', muted: true },
      { startRow: 1, text: '> Auto mode: edits & safe commands auto-approved', muted: false, promptTextMuted: true },
      { startRow: 2, text: '────────────────────────────────────────────────────────────', muted: true },
    ])).toEqual({ found: true, draft: null });

    // agy multi-line real draft & opaque [Image #1] token
    expect(extractPtyPromptDraft('agy', [
      { startRow: 0, text: '────────────────────────────────────────────────────────────', muted: true },
      { startRow: 1, text: '> 帮我修一下登录', muted: false, promptTextMuted: false },
      { startRow: 2, text: '  顺便加上单测', muted: false },
      { startRow: 3, text: '────────────────────────────────────────────────────────────', muted: true },
      { startRow: 4, text: '● Agent(gemini-reviewer: 评审) · Gemini 4 Neon   Checking... · 1m02s', muted: false },
    ])).toEqual({ text: '帮我修一下登录\n顺便加上单测', multiline: true, hasOpaqueToken: false });

    expect(extractPtyPromptDraft('agy', [
      { startRow: 0, text: '────────────────────────────────────────────────────────────', muted: true },
      { startRow: 1, text: '> [Image #1] 看看这个报错', muted: false, promptTextMuted: false },
      { startRow: 2, text: '────────────────────────────────────────────────────────────', muted: true },
    ])).toEqual({ text: '[Image #1] 看看这个报错', multiline: false, hasOpaqueToken: true });

    // claude placeholder vs real input
    expect(extractPtyPromptState('claude', [
      { startRow: 0, text: '────────────────────────────────────────────────────────────', muted: true },
      { startRow: 1, text: '❯\u00a0Try "fix typecheck errors"', muted: false, promptTextMuted: true },
      { startRow: 2, text: '────────────────────────────────────────────────────────────', muted: true },
    ])).toEqual({ found: true, draft: null });

    expect(extractPtyPromptDraft('claude', [
      { startRow: 0, text: '────────────────────────────────────────────────────────────', muted: true },
      { startRow: 1, text: '❯\u00a0检查状态栏样式', muted: false, promptTextMuted: false },
      { startRow: 2, text: '────────────────────────────────────────────────────────────', muted: true },
    ])).toEqual({ text: '检查状态栏样式', multiline: false, hasOpaqueToken: false });

    // codex muted placeholder vs real input
    expect(extractPtyPromptState('codex', [
      { startRow: 0, text: '› Explain this codebase', muted: false, promptTextMuted: true },
      { startRow: 1, text: '98% context left · ? for shortcuts', muted: true },
    ])).toEqual({ found: true, draft: null });

    expect(extractPtyPromptDraft('codex', [
      { startRow: 0, text: '› refactor parser', muted: false, promptTextMuted: false },
      { startRow: 1, text: '98% context left · ? for shortcuts', muted: true },
    ])).toEqual({ text: 'refactor parser', multiline: false, hasOpaqueToken: false });

    // Interactive menu or alternate screen must NEVER be misread as a draft!
    expect(extractPtyPromptState('claude', [
      { startRow: 0, text: 'Do you want to proceed?', muted: false },
      { startRow: 1, text: '❯ 1. Yes', muted: false },
      { startRow: 2, text: '  2. No', muted: false },
    ])).toEqual({ found: false, draft: null });

    expect(extractPtyPromptState('agy', [{ startRow: 0, text: '> hello', muted: false }], true)).toEqual({
      found: false,
      draft: null,
    });

    // Codex review regressions:
    // 1. Bright user text literally saying "Type a message" (promptTextMuted === false) must NOT be ignored as placeholder!
    expect(extractPtyPromptDraft('agy', [
      { startRow: 0, text: '────────────────────────────────────────────────────────────', muted: true },
      { startRow: 1, text: '> Type a message', muted: false, promptTextMuted: false },
      { startRow: 2, text: '────────────────────────────────────────────────────────────', muted: true },
    ])).toEqual({ text: 'Type a message', multiline: false, hasOpaqueToken: false });

    // 2. Single numbered draft line inside framed composer (`> 1. Write the tests`) is user text, NOT an interactive menu!
    expect(extractPtyPromptDraft('agy', [
      { startRow: 0, text: '────────────────────────────────────────────────────────────', muted: true },
      { startRow: 1, text: '> 1. Write the tests', muted: false, promptTextMuted: false },
      { startRow: 2, text: '────────────────────────────────────────────────────────────', muted: true },
    ])).toEqual({ text: '1. Write the tests', multiline: false, hasOpaqueToken: false });

    // 3. Tall 20-line framed draft stays readable instead of degrading to fallback!
    const tallBox = [
      { startRow: 0, text: '────────────────────────────────────────────────────────────', muted: true },
      { startRow: 1, text: '> line 1', muted: false, promptTextMuted: false },
      ...Array.from({ length: 19 }, (_, i) => ({ startRow: i + 2, text: `  line ${i + 2}`, muted: false })),
      { startRow: 21, text: '────────────────────────────────────────────────────────────', muted: true },
    ];
    const tallDraft = extractPtyPromptDraft('agy', tallBox);
    expect(tallDraft?.multiline).toBe(true);
    expect(tallDraft?.text.split('\n')).toHaveLength(20);
  });

  it('guards against isolated short wrapped tail ("评审结论。"), concurrent out-of-order subagent spawns, and stale subagent hooks', () => {
    // 1. Standalone wrapped tail "评审结论。" (first half scrolled off above tool anchor) must NOT mask `subagent` phase!
    const committed = [
      { id: 'a2', kind: 'assistant' as const, text: '核心回归 5 项全过，正在等待 `gemini-reviewer` 评审结论。' },
    ];
    const loneTailLines = [
      { startRow: 0, text: '● Agent(gemini-reviewer: 评审)(审查...) (ctrl+o to expand)', muted: false },
      { startRow: 1, text: '  评审结论。', muted: false },
      { startRow: 2, text: '────────────────────────────────────────────────────────────', muted: true },
      { startRow: 3, text: '>', muted: false },
      { startRow: 4, text: '────────────────────────────────────────────────────────────', muted: true },
      { startRow: 5, text: '● Agent(gemini-reviewer: 评审) · Gemini 4 Neon   Checking... · 1m10s', muted: false },
    ];
    const ext = extractPtyLiveFromLines('agy', loneTailLines);
    const live = composeLiveTail({
      session: {
        id: 's-tail', taskId: 't1', agent: 'agy', nativeSessionId: null, status: 'working',
        statusSince: 1000, startedAt: 1000, exitCode: null, cols: 120, rows: 36,
      },
      blocks: committed,
      activity: null,
      ptyExtract: ext,
      now: 5000,
    });
    expect(live?.phase).toBe('subagent');
    expect(live?.answerText).toBeUndefined();

    // 2. Concurrent subagents A & B where B's GENERIC completes BEFORE A's: bind by child prompt match, NOT blindly FIFO!
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-stream-race-'));
    dirs.push(dir);
    const idA = 'aaaaaaaa-1111-4111-8111-111111111111';
    const idB = 'bbbbbbbb-2222-4222-8222-222222222222';
    const tpA = childTranscriptFixture(dir, idA);
    const tpB = childTranscriptFixture(dir, idB);
    fs.writeFileSync(tpA, jl({ step_index: 0, type: 'SYSTEM_MESSAGE', content: 'content=Audit backend auth permissions in http.ts' }) + '\n');
    fs.writeFileSync(tpB, jl({ step_index: 0, type: 'SYSTEM_MESSAGE', content: 'content=Inspect frontend CSS grid overflow in styles.css' }) + '\n');
    const parentTp = path.join(dir, 'parent.jsonl');
    fs.writeFileSync(parentTp, jl(
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-11-25T13:00:00Z', content: '并行审查' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-25T13:00:02Z',
        tool_calls: [
          { name: 'invoke_subagent', args: { TypeName: '"gemini-reviewer"', Role: '"后端安全审查"', Prompt: '"Audit backend auth permissions in http.ts"' } },
          { name: 'invoke_subagent', args: { TypeName: '"gemini-reviewer"', Role: '"前端样式审查"', Prompt: '"Inspect frontend CSS grid overflow in styles.css"' } },
        ],
      },
      // B returns FIRST!
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-11-25T13:00:03Z',
        content: `Created the following subagent:\n{"conversationId":"${idB}","logAbsoluteUri":"file:///${tpB.replaceAll('\\', '/')}"}`,
      },
      // A returns SECOND!
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-11-25T13:00:04Z',
        content: `Created the following subagent:\n{"conversationId":"${idA}","logAbsoluteUri":"file:///${tpA.replaceAll('\\', '/')}"}`,
      },
    ) + '\n');

    const task: Task = {
      id: 't-race', projectId: 'p1', title: '并发', prompt: '并行审查', titleAuto: false,
      color: '#fff', agent: 'agy', sessionId: 's-race', createdAt: 1000, phase: 'active', phaseSince: 1000,
    };
    const session: SessionInfo = {
      id: 's-race', taskId: 't-race', agent: 'agy', nativeSessionId: 'cccccccc-3333-4333-8333-333333333333',
      status: 'working', statusSince: 1000, startedAt: 1000, exitCode: null, cols: 120, rows: 36, transcriptPath: parentTp,
    };
    const built = buildStreamData({ task, session, cards: [] });
    const subA = built.subagents.find(s => s.id === idA);
    const subB = built.subagents.find(s => s.id === idB);
    expect(subA?.role).toBe('后端安全审查');
    expect(subB?.role).toBe('前端样式审查');

    // 3. Delayed PreInvocation hook arriving AFTER Stop must NOT revive the stopped subagent!
    const watcher = createStreamWatcher({
      getSession: id => (id === 's-race' ? session : undefined),
      getTask: id => (id === 't-race' ? task : undefined),
      getCards: () => [],
      getActivity: () => null,
      getPromptWait: () => null,
    });
    const sent: string[] = [];
    const baseAt = Date.parse('2026-11-25T13:00:00Z');
    watcher.watch({ readyState: 1, send: d => sent.push(d) }, 's-race');
    watcher.onSubagentHook('s-race', 'Stop', { conversationId: idA, fullyIdle: true, initialNumSteps: 12 }, baseAt + 20_000);
    expect(JSON.parse(sent.at(-1)!).state.subagents.find((s: { id: string }) => s.id === idA)?.status).toBe('done');
    // Stale delayed PreInvocation with older hookAt must be ignored!
    watcher.onSubagentHook('s-race', 'PreInvocation', { conversationId: idA, initialNumSteps: 12 }, baseAt + 19_500);
    expect(JSON.parse(sent.at(-1)!).state.subagents.find((s: { id: string }) => s.id === idA)?.status).toBe('done');
    // Delayed PreInvocation arriving later on wall clock but with the SAME initialNumSteps must also be ignored!
    watcher.onSubagentHook('s-race', 'PreInvocation', { conversationId: idA, initialNumSteps: 12 }, baseAt + 25_000);
    expect(JSON.parse(sent.at(-1)!).state.subagents.find((s: { id: string }) => s.id === idA)?.status).toBe('done');
    // A genuinely new invocation with strictly greater initialNumSteps and newer hookAt revives it.
    watcher.onSubagentHook('s-race', 'PreInvocation', { conversationId: idA, initialNumSteps: 15 }, baseAt + 30_000);
    expect(JSON.parse(sent.at(-1)!).state.subagents.find((s: { id: string }) => s.id === idA)?.status).toBe('running');
    watcher.close();

    // 4. Out-of-order GENERIC ERROR carrying explicit tool_call_id for B must mark B (NOT A) error in BOTH tray AND timeline!
    const errRaw = jl(
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-11-25T13:10:00Z', content: '并行失败测试' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-25T13:10:01Z',
        tool_calls: [
          { id: 'call-A', name: 'invoke_subagent', args: { TypeName: '"gemini-reviewer"', Role: '"审查 A"', Prompt: '"Check A"' } },
          { id: 'call-B', name: 'invoke_subagent', args: { TypeName: '"gemini-reviewer"', Role: '"审查 B"', Prompt: '"Check B"' } },
        ],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'ERROR',
        tool_call_id: 'call-B',
        created_at: '2026-11-25T13:10:02Z',
        content: 'Subagent launch failed: quota exceeded',
      },
    );
    const errParsed = parseStreamData('agy', errRaw, 'err');
    expect(errParsed.subagents.find(s => s.role === '审查 A')?.status).toBe('running');
    expect(errParsed.subagents.find(s => s.role === '审查 B')?.status).toBe('error');
    const stepBlock = errParsed.blocks.find(b => b.kind === 'step');
    expect(stepBlock?.kind).toBe('step');
    if (stepBlock?.kind === 'step') {
      expect(stepBlock.active).toBe(true);
      expect(stepBlock.tools.find(t => t.id === 'call-A')?.status).toBe('running');
      expect(stepBlock.tools.find(t => t.id === 'call-B')?.status).toBe('error');
    }
  });

  it('never resurrects earlier feedback cards at the bottom after later terminal/forward turns, and renders consecutive queued messages cleanly', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-stream-pending-'));
    dirs.push(dir);
    const tp = path.join(dir, 'agy.jsonl');
    const t1 = Date.parse('2026-11-25T14:07:34Z');
    const t2 = Date.parse('2026-11-25T14:29:24Z');
    const t3 = Date.parse('2026-11-25T14:29:40Z');
    fs.writeFileSync(tp, jl(
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-11-25T14:07:34Z', content: '<USER_REQUEST>\n对话模式支持复制 md 和视频文件\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-25T14:10:00Z', content: '已完成多文件粘贴支持。' },
      // Later turn came via Shoal delegation forward or Terminal typing (no feedback card created).
      { step_index: 2, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-11-25T14:29:24Z', content: '<USER_REQUEST>\n评审者（Codex，第 2 轮）给出了评审结论\n</USER_REQUEST>' },
      { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-25T14:29:40Z', content: '虾哥，刚才已修复并关闭评审会话。' },
    ) + '\n');

    const task: Task = {
      id: 't-pend', projectId: 'p1', title: '多轮回归', prompt: '初始', titleAuto: false,
      color: '#fff', agent: 'agy', sessionId: 's-pend', createdAt: t1 - 5000, phase: 'active', phaseSince: t1 - 5000,
    };
    const session: SessionInfo = {
      id: 's-pend', taskId: 't-pend', agent: 'agy', nativeSessionId: 'dddddddd-4444-4444-8444-444444444444',
      status: 'needs_you', statusSince: t3, startedAt: t1 - 5000, exitCode: null, cols: 120, rows: 36, transcriptPath: tp,
    };
    const cards = [
      { id: 'fb1', taskId: 't-pend', sessionId: 's-pend', kind: 'feedback' as const, body: '对话模式支持复制 md 和视频文件', createdAt: t1 - 200 },
    ];

    // 1. Offline / fallback path (no pendingInputs): earlier fb1 already appeared at step 0, must NOT resurrect after step 3!
    const fallbackRes = buildStreamData({ task, session, cards });
    expect(fallbackRes.blocks.at(-1)).toMatchObject({ kind: 'assistant', text: '虾哥，刚才已修复并关闭评审会话。' });
    expect(fallbackRes.blocks.filter(b => b.kind === 'user' && b.text.includes('md 和视频'))).toHaveLength(1);

    // 2. Live runtime path with empty queue: zero resurrection!
    const liveIdleRes = buildStreamData({ task, session, cards, pendingInputs: [] });
    expect(liveIdleRes.blocks.at(-1)).toMatchObject({ kind: 'assistant', text: '虾哥，刚才已修复并关闭评审会话。' });
    expect(liveIdleRes.blocks.filter(b => b.kind === 'user')).toHaveLength(2);

    // 3. Consecutive multi-send while working: both queued messages appear in FIFO order tagged `pending: 'queued'`,
    //    even if one repeats an earlier turn's text, while a landed `sending` item deduplicates cleanly!
    const liveQueuedRes = buildStreamData({
      task,
      session: { ...session, status: 'working', statusSince: t3 + 1000, queued: 2 },
      cards,
      pendingInputs: [
        { id: 'p-1', text: '评审者（Codex，第 2 轮）给出了评审结论', at: t2, state: 'sending' },
        { id: 'p-2', text: '连续第 1 条排队消息', at: t3 + 1100, state: 'queued' },
        { id: 'p-3', text: '连续第 2 条排队消息', at: t3 + 1200, state: 'queued' },
      ],
    });
    const tail2 = liveQueuedRes.blocks.slice(-2);
    expect(tail2).toEqual([
      { id: 'pending-p-2', kind: 'user', text: '连续第 1 条排队消息', at: t3 + 1100, pending: 'queued', pendingId: 'p-2' },
      { id: 'pending-p-3', kind: 'user', text: '连续第 2 条排队消息', at: t3 + 1200, pending: 'queued', pendingId: 'p-3' },
    ]);

    // 4. Invisible Unicode format chars (e.g. ZWNJ \u200c copied from web pages) stripped by PTY/CLI on paste
    //    must still deduplicate immediately against the landed transcript USER_INPUT block, even before
    //    latestTranscriptAt advances past PENDING_TRANSCRIPT_ADVANCE_MS (1.5s).
    const tpZwnj = path.join(dir, 'zwnj.jsonl');
    const tZwnj = Date.parse('2026-12-02T13:24:16Z');
    fs.writeFileSync(tpZwnj, jl(
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-02T13:24:16Z', content: '<USER_REQUEST>\n下雪应该是：视觉：雪花纷纷扬扬，像柳絮或碎玉。\n听觉：雪落时簌簌轻响。\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'RUNNING', created_at: '2026-12-02T13:24:17Z', thinking: 'thinking...' },
    ) + '\n');
    const zwnjRes = buildStreamData({
      task: { ...task, prompt: '' },
      session: { ...session, status: 'working', statusSince: tZwnj + 100, transcriptPath: tpZwnj },
      cards: [],
      pendingInputs: [
        { id: 'p-zwnj', text: '下雪应该是：视觉\u200c：雪花纷纷扬扬，像柳絮或碎玉。\n\u200c听觉\u200c：雪落时簌簌轻响。', at: tZwnj + 200, state: 'sending' },
      ],
    });
    expect(zwnjRes.blocks.filter(b => b.kind === 'user')).toHaveLength(1);
    expect(zwnjRes.blocks.some(b => b.kind === 'user' && b.pending === 'sending')).toBe(false);
  });

  it('binds real agy timestamped & truncated subagent receipts, disambiguates shared-prefix parallel reviewers, settles replies, and prunes earlier turns', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-stream-real-agy-sub-'));
    dirs.push(dir);
    const sharedPrefix = 'You are a strict pre-publication reviewer. Do not use any tools; everything you need is below. Follow all factual and tone rules carefully. ';
    const id1 = '11111111-1111-4111-8111-111111111111';
    const id2 = '22222222-2222-4222-8222-222222222222';
    const id3 = '33333333-3333-4333-8333-333333333333';
    const mainId = '2f717725-a06f-4bd5-b60d-54a00f3786a6';
    const tp1 = childTranscriptFixture(dir, id1);
    const tp2 = childTranscriptFixture(dir, id2);
    const tp3 = childTranscriptFixture(dir, id3);

    fs.writeFileSync(tp1, jl(
      { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-11-28T04:17:54Z', content: `[Message] sender=${mainId} content=${sharedPrefix}Review 5 outreach drafts.` },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-28T04:20:00Z', model: 'gemini-4-neon-xhigh', content: 'Review done.' },
    ) + '\n');
    fs.writeFileSync(tp2, jl(
      { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-11-28T04:17:55Z', content: `[Message] sender=${mainId} content=${sharedPrefix}Review a Phaser forum post.` },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-28T04:20:30Z', model: 'gemini-4-neon-xhigh', content: 'Phaser review done.' },
    ) + '\n');
    // Subagent 3 finishes in its own transcript without emitting a parent SYSTEM_MESSAGE (fallback completion check).
    fs.writeFileSync(tp3, jl(
      { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-11-28T04:25:00Z', content: `[Message] sender=${mainId} content=Silent child review task.` },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-28T04:26:00Z', model: 'gemini-4-neon-xhigh', content: 'Completed silently.' },
    ) + '\n');

    const parentTp = path.join(dir, 'transcript_full.jsonl');
    const realReceipt = (cid: string, truncated = false) =>
      `Created At: 2026-11-28T12:17:04+08:00\nCompleted At: 2026-11-28T12:17:53+08:00\nCreated the following subagent:\n{\n  "conversationId": "${cid}",\n  "logAbsoluteUri": "file:///C:/brain/${cid}/transcript.jsonl"` +
      (truncated
        ? ',\n  "workspaceUris": [\n    "file:///C:/trun...'
        : '\n}\nThe subagent will send you a message when it has completed its task or requires guidance. There is no need to poll for its response.');

    const turn1Lines = [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-11-28T04:15:00Z', content: '并行发布前评审' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-28T04:15:33Z',
        model: 'gemini-4-neon-xhigh',
        tool_calls: [
          { name: 'invoke_subagent', args: { TypeName: '"gemini-reviewer"', Role: '"Outreach Pre-Publish Reviewer"', Prompt: JSON.stringify(`${sharedPrefix}Review 5 outreach drafts.`) } },
          { name: 'invoke_subagent', args: { TypeName: '"gemini-reviewer"', Role: '"Phaser Post Pre-Publish Reviewer"', Prompt: JSON.stringify(`${sharedPrefix}Review a Phaser forum post.`) } },
        ],
      },
      // Background task notification with `sender=<main>/task-42` must NOT match any subagent UUID.
      { step_index: 2, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-11-28T04:16:00Z', content: `[Message] sender=${mainId}/task-42 content=Task completed` },
      // Real agy receipts with leading timestamps + trailing guidance (and truncated variant for id2), no tool_call_id!
      { step_index: 3, type: 'GENERIC', status: 'DONE', created_at: '2026-11-28T04:17:04Z', content: realReceipt(id1, false) },
      { step_index: 4, type: 'GENERIC', status: 'DONE', created_at: '2026-11-28T04:17:12Z', content: realReceipt(id2, true) },
      { step_index: 5, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-11-28T04:20:49Z', content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-28T04:20:49Z sender=${id2} priority=MESSAGE_PRIORITY_HIGH content=VERDICT: PASS (Phaser)\n</SYSTEM_MESSAGE>` },
      { step_index: 6, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-11-28T04:21:25Z', content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-28T04:21:25Z sender=${id1} priority=MESSAGE_PRIORITY_HIGH content=VERDICT: PASS (Outreach)\n</SYSTEM_MESSAGE>` },
      {
        step_index: 7,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-28T04:24:50Z',
        model: 'gemini-4-neon-xhigh',
        tool_calls: [
          { name: 'invoke_subagent', args: { TypeName: '"gemini-reviewer"', Role: '"Silent Reviewer"', Prompt: '"Silent child review task."' } },
        ],
      },
      { step_index: 8, type: 'GENERIC', status: 'DONE', created_at: '2026-11-28T04:24:55Z', content: realReceipt(id3, false) },
    ];
    fs.writeFileSync(parentTp, jl(...turn1Lines) + '\n');

    const task: Task = {
      id: 't-real-sub', projectId: 'p1', title: '真实子代理', prompt: '并行发布前评审', titleAuto: false,
      color: '#fff', agent: 'agy', sessionId: 's-real-sub', createdAt: 1000, phase: 'active', phaseSince: 1000,
    };
    const session: SessionInfo = {
      id: 's-real-sub', taskId: 't-real-sub', agent: 'agy', nativeSessionId: mainId,
      status: 'working', statusSince: 1000, startedAt: 1000, exitCode: null, cols: 120, rows: 36, transcriptPath: parentTp,
    };

    // During Turn 1: all 3 bound to real UUIDs and settled to `done` (never stuck in `running`!).
    const builtTurn1 = buildStreamData({ task, session, cards: [] });
    expect(builtTurn1.subagents).toHaveLength(3);
    expect(builtTurn1.subagents.find(s => s.id === id1)).toMatchObject({ role: 'Outreach Pre-Publish Reviewer', status: 'done', summary: 'VERDICT: PASS (Outreach)' });
    expect(builtTurn1.subagents.find(s => s.id === id2)).toMatchObject({ role: 'Phaser Post Pre-Publish Reviewer', status: 'done', summary: 'VERDICT: PASS (Phaser)' });
    expect(builtTurn1.subagents.find(s => s.id === id3)).toMatchObject({ role: 'Silent Reviewer', status: 'done' });

    // Once user sends Turn 2: ALL 3 completed subagents from Turn 1 are pruned completely!
    fs.appendFileSync(parentTp, jl(
      { step_index: 9, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-11-28T05:00:00Z', content: '继续下一步' },
    ) + '\n');
    const builtTurn2 = buildStreamData({ task, session, cards: [] });
    expect(builtTurn2.subagents).toEqual([]);
  });

  it('prevents quoted-prompt cross-binding, non-spawn explicit tool_call_id hijacking, and premature done on active re-dispatches', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-stream-sub-edge-'));
    dirs.push(dir);
    const mainId = '2f717725-a06f-4bd5-b60d-54a00f3786a6';
    const backendId = 'aaaaaaaa-1111-4111-8111-111111111111';
    const frontendId = 'bbbbbbbb-2222-4222-8222-222222222222';
    const fakeHijackId = 'cccccccc-3333-4333-8333-333333333333';
    const redispatchId = 'dddddddd-4444-4444-8444-444444444444';

    const frontendPrompt = 'Check button spacing';
    const backendPrompt = `Audit auth flow and cross-check Frontend Reviewer task: ${frontendPrompt}`;
    const tpBackend = childTranscriptFixture(dir, backendId);
    const tpFrontend = childTranscriptFixture(dir, frontendId);
    const tpRedispatch = childTranscriptFixture(dir, redispatchId);

    fs.writeFileSync(tpBackend, jl(
      { step_index: 0, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-11-28T06:00:01Z', content: `<SYSTEM_MESSAGE>\n[Message] sender=${mainId} content=${backendPrompt}\n</SYSTEM_MESSAGE>` },
      // Round 1 DONE followed by Round 2 RUNNING (no tool_calls) must clear `settled` and stay running!
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-28T06:00:10Z', content: 'Draft findings' },
      { step_index: 2, type: 'PLANNER_RESPONSE', status: 'RUNNING', created_at: '2026-11-28T06:00:20Z', thinking: 'Re-checking edge case...' },
    ) + '\n');
    fs.writeFileSync(tpFrontend, jl(
      { step_index: 0, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-11-28T06:00:02Z', content: `<SYSTEM_MESSAGE>\n[Message] sender=${mainId} content=${frontendPrompt}\n</SYSTEM_MESSAGE>` },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-28T06:00:15Z', content: 'Spacing OK' },
    ) + '\n');
    fs.writeFileSync(tpRedispatch, jl(
      { step_index: 0, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-11-28T06:01:00Z', content: `<SYSTEM_MESSAGE>\n[Message] sender=${mainId} content=Long running verifier task\n</SYSTEM_MESSAGE>` },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-28T06:01:10Z', content: 'Round 1 complete' },
    ) + '\n');

    const parentTp = path.join(dir, 'transcript_full.jsonl');
    fs.writeFileSync(parentTp, jl(
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-11-28T06:00:00Z', content: '评审前后端' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-28T06:00:01Z',
        tool_calls: [
          { id: 'call-read-1', name: 'read_file', args: { Path: '"notes.txt"' } },
          { id: 'call-sub-be', name: 'invoke_subagent', args: { TypeName: '"gemini-reviewer"', Role: '"Backend Reviewer"', Prompt: JSON.stringify(backendPrompt) } },
          { id: 'call-sub-fe', name: 'invoke_subagent', args: { TypeName: '"gemini-reviewer"', Role: '"Frontend Reviewer"', Prompt: JSON.stringify(frontendPrompt) } },
        ],
      },
      // A read_file tool result with its own explicit `tool_call_id` quoting receipt text must NOT bind any spawn!
      { step_index: 2, type: 'GENERIC', status: 'DONE', tool_call_id: 'call-read-1', created_at: '2026-11-28T06:00:02Z', content: `Created the following subagent:\n{"conversationId":"${fakeHijackId}"}` },
      // Receipts without tool_call_id -> disambiguated strictly without B's role bonus overriding A's exact match.
      { step_index: 3, type: 'GENERIC', status: 'DONE', created_at: '2026-11-28T06:00:03Z', content: `Created At: 2026-11-28T14:00:03+08:00\nCreated the following subagent:\n{"conversationId":"${backendId}"}` },
      { step_index: 4, type: 'GENERIC', status: 'DONE', created_at: '2026-11-28T06:00:04Z', content: `Created At: 2026-11-28T14:00:04+08:00\nCreated the following subagent:\n{"conversationId":"${frontendId}"}` },
      // Round-1 reply arrives BEFORE binding, then round-2 `send_message` arrives BEFORE binding -> must stay running!
      {
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-28T06:01:00Z',
        tool_calls: [
          { name: 'invoke_subagent', args: { TypeName: '"gemini-reviewer"', Role: '"Re-dispatched Reviewer"', Prompt: '"Long running verifier task"' } },
        ],
      },
      { step_index: 6, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-11-28T06:01:12Z', content: `<SYSTEM_MESSAGE>\n[Message] sender=${redispatchId} content=Round 1 verdict\n</SYSTEM_MESSAGE>` },
      {
        step_index: 7,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-28T06:01:20Z',
        tool_calls: [
          { name: 'send_message', args: { Recipient: JSON.stringify(redispatchId), Message: '"Check round 2"' } },
        ],
      },
      { step_index: 8, type: 'GENERIC', status: 'DONE', created_at: '2026-11-28T06:01:22Z', content: `Created the following subagent:\n{"conversationId":"${redispatchId}"}` },
    ) + '\n');

    const task: Task = {
      id: 't-edge', projectId: 'p1', title: '边界验证', prompt: '评审前后端', titleAuto: false,
      color: '#fff', agent: 'agy', sessionId: 's-edge', createdAt: 1000, phase: 'active', phaseSince: 1000,
    };
    const session: SessionInfo = {
      id: 's-edge', taskId: 't-edge', agent: 'agy', nativeSessionId: mainId,
      status: 'working', statusSince: 1000, startedAt: 1000, exitCode: null, cols: 120, rows: 36, transcriptPath: parentTp,
    };

    const built = buildStreamData({ task, session, cards: [] });
    expect(built.subagents.find(s => s.id === fakeHijackId)).toBeUndefined();
    expect(built.subagents.find(s => s.id === backendId)).toMatchObject({ role: 'Backend Reviewer', status: 'running' });
    expect(built.subagents.find(s => s.id === frontendId)).toMatchObject({ role: 'Frontend Reviewer', status: 'done' });
    const rd = built.subagents.find(s => s.id === redispatchId);
    expect(rd).toMatchObject({ role: 'Re-dispatched Reviewer', status: 'running' });
    expect(rd?.summary ?? '').not.toContain('Round 1 verdict');
  });

  it('watcher detects late-arriving child transcripts and transitions bound subagent from running to done without parent changes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-stream-late-child-'));
    dirs.push(dir);
    const mainId = '2f717725-a06f-4bd5-b60d-54a00f3786a6';
    const subId = 'eeeeeeee-5555-4555-8555-555555555555';
    const parentTp = path.join(dir, 'transcript_full.jsonl');

    // Child transcript does NOT exist on disk yet when the parent receipt binds `subId`!
    fs.writeFileSync(parentTp, jl(
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-11-28T06:05:00Z', content: '迟到子日志' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-28T06:05:01Z',
        tool_calls: [{ name: 'invoke_subagent', args: { TypeName: '"gemini-reviewer"', Role: '"Late Child Reviewer"', Prompt: '"Inspect later"' } }],
      },
      { step_index: 2, type: 'GENERIC', status: 'DONE', created_at: '2026-11-28T06:05:02Z', content: `Created the following subagent:\n{"conversationId":"${subId}"}` },
    ) + '\n');

    const task: Task = {
      id: 't-late', projectId: 'p1', title: '迟到子日志', prompt: '迟到子日志', titleAuto: false,
      color: '#fff', agent: 'agy', sessionId: 's-late', createdAt: 1000, phase: 'active', phaseSince: 1000,
    };
    const session: SessionInfo = {
      id: 's-late', taskId: 't-late', agent: 'agy', nativeSessionId: mainId,
      status: 'working', statusSince: 1000, startedAt: 1000, exitCode: null, cols: 120, rows: 36, transcriptPath: parentTp,
    };

    const frames: SessionStreamState[] = [];
    const client = {
      readyState: 1,
      send(data: string) {
        const msg = JSON.parse(data) as { t: string; state: SessionStreamState };
        if (msg.t === 'stream') frames.push(msg.state);
      },
    };
    const watcher = createStreamWatcher({
      getSession: (id) => (id === 's-late' ? session : undefined),
      getTask: (id) => (id === 't-late' ? task : undefined),
      getCards: () => [],
      getActivity: () => null,
      getPromptWait: () => null,
    });
    try {
      watcher.watch(client, 's-late');
      expect(frames.at(-1)?.subagents).toHaveLength(1);
      expect(frames.at(-1)?.subagents?.[0]).toMatchObject({ id: subId, status: 'running' });

      // Now child transcript appears late on disk already completed (parent transcript unchanged, no hooks!).
      const childTp = childTranscriptFixture(dir, subId);
      fs.writeFileSync(childTp, jl(
        { step_index: 0, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-11-28T06:05:03Z', content: `[Message] sender=${mainId} content=Inspect later` },
        { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-28T06:05:10Z', content: 'Finished cleanly.' },
      ) + '\n');

      // Wait for watcher poll (~120ms) to pick up the late-arriving child transcript automatically.
      const deadline = Date.now() + 1200;
      while (Date.now() < deadline && frames.at(-1)?.subagents?.[0]?.status !== 'done') {
        await new Promise(r => setTimeout(r, 40));
      }
      expect(frames.at(-1)?.subagents?.[0]).toMatchObject({ id: subId, status: 'done' });
    } finally {
      watcher.close();
    }
  });

  it('guards stale out-of-order replies (bound & unbound), disambiguates >2048-char shared-head+tail prompts differing in the middle, and avoids TOCTOU watcher sig caching', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-stream-r2-edge-'));
    dirs.push(dir);
    const mainId = '2f717725-a06f-4bd5-b60d-54a00f3786a6';
    const boundSubId = '12121212-1111-4111-8111-111111111111';
    const unboundSubId = '34343434-2222-4222-8222-222222222222';
    const longAId = '56565656-3333-4333-8333-333333333333';
    const longBId = '78787878-4444-4444-8444-444444444444';

    const sharedHead = 'Shared review preamble. '.repeat(110); // > 2500 chars
    const sharedTail = ' Return PASS or FAIL with exact file:line citations.'.repeat(8); // > 400 chars
    const promptA = `${sharedHead}TARGET_SECTION: auth/session.ts token rotation${sharedTail}`;
    const promptB = `${sharedHead}TARGET_SECTION: web/DockTray.tsx collapse timer${sharedTail}`;

    const tpA = childTranscriptFixture(dir, longAId);
    const tpB = childTranscriptFixture(dir, longBId);
    fs.writeFileSync(tpA, jl(
      { step_index: 0, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-11-28T07:00:01Z', content: `<SYSTEM_MESSAGE>\n[Message] sender=${mainId} content=${promptA}\n</SYSTEM_MESSAGE>` },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-28T07:00:10Z', content: 'Auth review done' },
    ) + '\n');
    fs.writeFileSync(tpB, jl(
      { step_index: 0, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-11-28T07:00:02Z', content: `<SYSTEM_MESSAGE>\n[Message] sender=${mainId} content=${promptB}\n</SYSTEM_MESSAGE>` },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-28T07:00:11Z', content: 'DockTray review done' },
    ) + '\n');

    const parentTp = path.join(dir, 'transcript_full.jsonl');
    fs.writeFileSync(parentTp, jl(
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-11-28T07:00:00Z', content: '边界复核' },
      // 1. Already-bound subagent re-dispatched at 07:00:20, then late round-1 reply with timestamp 07:00:05 arrives -> must stay running!
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-28T07:00:01Z',
        tool_calls: [{ name: 'invoke_subagent', args: { TypeName: '"gemini-reviewer"', Role: '"Bound Redispatch"', Prompt: '"Check bound redispatch"' } }],
      },
      { step_index: 2, type: 'GENERIC', status: 'DONE', created_at: '2026-11-28T07:00:02Z', content: `Created the following subagent:\n{"conversationId":"${boundSubId}"}` },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-28T07:00:20Z',
        tool_calls: [{ name: 'send_message', args: { Recipient: JSON.stringify(boundSubId), Message: '"Round 2 follow-up"' } }],
      },
      { step_index: 4, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-11-28T07:00:05Z', content: `<SYSTEM_MESSAGE>\n[Message] sender=${boundSubId} content=Stale round 1 reply\n</SYSTEM_MESSAGE>` },

      // 2. Unbound subagent receives newer round-2 reply (07:00:35) BEFORE older stale round-1 reply (07:00:10), then receipt binds -> must preserve round-2 done!
      {
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-28T07:00:05Z',
        tool_calls: [{ name: 'invoke_subagent', args: { TypeName: '"gemini-reviewer"', Role: '"Unbound OutOfOrder"', Prompt: '"Check unbound out-of-order"' } }],
      },
      {
        step_index: 6,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-28T07:00:25Z',
        tool_calls: [{ name: 'send_message', args: { Recipient: JSON.stringify(unboundSubId), Message: '"Round 2"' } }],
      },
      { step_index: 7, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-11-28T07:00:35Z', content: `<SYSTEM_MESSAGE>\n[Message] sender=${unboundSubId} content=Fresh round 2 verdict\n</SYSTEM_MESSAGE>` },
      { step_index: 8, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-11-28T07:00:10Z', content: `<SYSTEM_MESSAGE>\n[Message] sender=${unboundSubId} content=Late stale round 1 verdict\n</SYSTEM_MESSAGE>` },
      { step_index: 9, type: 'GENERIC', status: 'DONE', created_at: '2026-11-28T07:00:36Z', content: `Created the following subagent:\n{"conversationId":"${unboundSubId}"}` },

      // 3. Two parallel >2048-char prompts with identical prefix AND identical suffix, differing only in the middle -> both must bind and finish!
      {
        step_index: 10,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-28T07:00:40Z',
        tool_calls: [
          { name: 'invoke_subagent', args: { TypeName: '"gemini-reviewer"', Role: '"Auth Reviewer"', Prompt: JSON.stringify(promptA) } },
          { name: 'invoke_subagent', args: { TypeName: '"gemini-reviewer"', Role: '"DockTray Reviewer"', Prompt: JSON.stringify(promptB) } },
        ],
      },
      { step_index: 11, type: 'GENERIC', status: 'DONE', created_at: '2026-11-28T07:00:41Z', content: `Created the following subagent:\n{"conversationId":"${longAId}"}` },
      { step_index: 12, type: 'GENERIC', status: 'DONE', created_at: '2026-11-28T07:00:42Z', content: `Created the following subagent:\n{"conversationId":"${longBId}"}` },
      { step_index: 13, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-11-28T07:00:50Z', content: `<SYSTEM_MESSAGE>\n[Message] sender=${longAId} content=PASS auth\n</SYSTEM_MESSAGE>` },
      { step_index: 14, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-11-28T07:00:51Z', content: `<SYSTEM_MESSAGE>\n[Message] sender=${longBId} content=PASS docktray\n</SYSTEM_MESSAGE>` },
    ) + '\n');

    const task: Task = {
      id: 't-r2', projectId: 'p1', title: 'R2边界', prompt: '边界复核', titleAuto: false,
      color: '#fff', agent: 'agy', sessionId: 's-r2', createdAt: 1000, phase: 'active', phaseSince: 1000,
    };
    const session: SessionInfo = {
      id: 's-r2', taskId: 't-r2', agent: 'agy', nativeSessionId: mainId,
      status: 'working', statusSince: 1000, startedAt: 1000, exitCode: null, cols: 120, rows: 36, transcriptPath: parentTp,
    };

    const built = buildStreamData({ task, session, cards: [] });
    // 1. Bound subagent ignored stale round-1 reply and stayed running
    const bSub = built.subagents.find(s => s.id === boundSubId);
    expect(bSub).toMatchObject({ role: 'Bound Redispatch', status: 'running' });
    expect(bSub?.summary ?? '').not.toContain('Stale round 1');
    // 2. Unbound subagent preserved newer round-2 reply over stale late round-1 reply
    expect(built.subagents.find(s => s.id === unboundSubId)).toMatchObject({
      role: 'Unbound OutOfOrder',
      status: 'done',
      summary: 'Fresh round 2 verdict',
    });
    // 3. Long prompts differing only in the middle bound to exact UUIDs and settled
    expect(built.subagents.find(s => s.id === longAId)).toMatchObject({ role: 'Auth Reviewer', status: 'done', summary: 'PASS auth' });
    expect(built.subagents.find(s => s.id === longBId)).toMatchObject({ role: 'DockTray Reviewer', status: 'done', summary: 'PASS docktray' });
    // 4. `observedSubagentFileSigs` records exact observed file signatures (TOCTOU-free)
    expect(built.observedSubagentFileSigs.length).toBeGreaterThanOrEqual(2);
    expect(built.missingSubagents.map(m => m.id)).toContain(boundSubId);
  });
});

describe('turn errors & interruption visibility across CLIs', () => {
  it('agy: merges consecutive ERROR_MESSAGE retries (reading `error` field) and marks transient retries as recovered', () => {
    const eofErr = (n: number) =>
      `API error (attempt ${n}): request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": Post "https://oauth2.googleapis.com/token": EOF`;
    const raw = jl(
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-01T12:30:00Z', content: '<USER_REQUEST>\n实现协议\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T12:30:05Z', content: '开始生成协议。', tool_calls: [] },
      { step_index: 2, source: 'SYSTEM', type: 'ERROR_MESSAGE', status: 'DONE', error: eofErr(1), created_at: '2026-12-01T12:37:18Z' },
      { step_index: 3, source: 'SYSTEM', type: 'ERROR_MESSAGE', status: 'DONE', error: eofErr(2), created_at: '2026-12-01T12:37:25Z' },
      { step_index: 4, source: 'SYSTEM', type: 'ERROR_MESSAGE', status: 'DONE', error: eofErr(8), created_at: '2026-12-01T12:39:23Z' },
      { step_index: 5, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-01T12:57:01Z', content: '<USER_REQUEST>\n继续\n</USER_REQUEST>' },
      { step_index: 6, source: 'SYSTEM', type: 'ERROR_MESSAGE', status: 'DONE', error: 'API error (attempt 1): wsasend: An existing connection was forcibly closed', created_at: '2026-12-01T12:57:05Z' },
      { step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T12:57:10Z', content: '重试后继续完成。', tool_calls: [] },
    );

    const blocks = parseStreamBlocks('agy', raw, 'agy-err');
    expect(blocks.map(b => b.kind)).toEqual(['user', 'assistant', 'error', 'user', 'error', 'assistant']);

    const fatalErr = blocks[2];
    expect(fatalErr.kind).toBe('error');
    if (fatalErr.kind === 'error') {
      expect(fatalErr.severity).toBe('error');
      expect(fatalErr.summary).toBe('网络连接异常，请求失败');
      expect(fatalErr.attempts).toBe(8);
      expect(fatalErr.recovered).toBeUndefined();
      expect(fatalErr.detail).toContain('oauth2.googleapis.com/token');
    }

    const transientErr = blocks[4];
    expect(transientErr.kind).toBe('error');
    if (transientErr.kind === 'error') {
      expect(transientErr.recovered).toBe(true);
    }
  });

  it('claude: surfaces isApiErrorMessage and turns [Request interrupted by user] into an interruption block', () => {
    const raw = jl(
      { type: 'user', timestamp: '2026-12-01T12:00:00Z', message: { content: '检查构建' } },
      {
        type: 'assistant',
        timestamp: '2026-12-01T12:00:10Z',
        isApiErrorMessage: true,
        apiError: 'stream_idle_timeout',
        error: 'server_error',
        message: { content: [{ type: 'text', text: 'API Error: The response stopped arriving. The response above may be incomplete.' }] },
      },
      { type: 'user', timestamp: '2026-12-01T12:01:00Z', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } },
    );

    const blocks = parseStreamBlocks('claude', raw, 'cl-err');
    expect(blocks.map(b => b.kind)).toEqual(['user', 'error', 'error']);
    if (blocks[1].kind === 'error') {
      expect(blocks[1].severity).toBe('error');
      expect(blocks[1].summary).toBe('响应超时，连接已断开');
      expect(blocks[1].detail).toContain('stopped arriving');
    }
    if (blocks[2].kind === 'error') {
      expect(blocks[2].severity).toBe('interrupted');
      expect(blocks[2].summary).toBe('本轮任务已中断');
    }
  });

  it('codex: surfaces event_msg turn_aborted and stream_error records', () => {
    const raw = jl(
      { type: 'response_item', timestamp: '2026-12-01T12:00:00Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '跑一下测试' }] } },
      { type: 'event_msg', timestamp: '2026-12-01T12:00:05Z', payload: { type: 'turn_aborted', reason: 'interrupted' } },
      { type: 'event_msg', timestamp: '2026-12-01T12:00:10Z', payload: { type: 'stream_error', message: 'connection reset by peer' } },
    );

    const blocks = parseStreamBlocks('codex', raw, 'cx-err');
    expect(blocks.map(b => b.kind)).toEqual(['user', 'error', 'error']);
    if (blocks[1].kind === 'error') {
      expect(blocks[1].severity).toBe('interrupted');
    }
    if (blocks[2].kind === 'error') {
      expect(blocks[2].severity).toBe('error');
      expect(blocks[2].summary).toBe('网络连接异常，请求失败');
    }
  });

  it('buildStreamData: falls back to session.turnError and abnormal exitCode and marks unfinished tools as error', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-turn-err-'));
    dirs.push(dir);
    const tp = path.join(dir, 'transcript.jsonl');
    fs.writeFileSync(tp, jl(
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-01T12:00:00Z', content: '<USER_REQUEST>\n修协议\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T12:00:02Z', tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm test"' } }] },
    ) + '\n');

    const task: Task = {
      id: 't-err', projectId: 'p1', title: '修协议', prompt: '修协议', titleAuto: false,
      color: '#fff', agent: 'agy', sessionId: 's-err', createdAt: 1000, phase: 'active', phaseSince: 1000,
    };
    const session: SessionInfo = {
      id: 's-err', taskId: 't-err', agent: 'agy', nativeSessionId: 'conv-err',
      status: 'needs_you', statusSince: 5000, startedAt: 1000, exitCode: null, cols: 120, rows: 36, transcriptPath: tp,
      turnError: { kind: 'error', message: '网络连接异常，请求失败', detail: 'EOF', at: 5000 },
    };

    const built = buildStreamData({ task, session, cards: [] });
    expect(built.blocks.map(b => b.kind)).toEqual(['user', 'step', 'error']);
    if (built.blocks[1].kind === 'step') {
      expect(built.blocks[1].active).toBe(false);
      expect(built.blocks[1].tools[0].status).toBe('error');
    }
    if (built.blocks[2].kind === 'error') {
      expect(built.blocks[2].summary).toBe('网络连接异常，请求失败');
      expect(built.blocks[2].detail).toBe('EOF');
    }

    // Non-zero exit without turnError also surfaces an abnormal exit block.
    const exitedSession: SessionInfo = { ...session, status: 'exited', exitCode: 1, turnError: undefined };
    const builtExited = buildStreamData({ task, session: exitedSession, cards: [] });
    const tail = builtExited.blocks.at(-1);
    expect(tail?.kind).toBe('error');
    if (tail?.kind === 'error') {
      expect(tail.summary).toContain('退出码 1');
    }
  });

  it('composeLiveTail surfaces retrying error phase instead of falling back to preparing', () => {
    const session: SessionInfo = {
      id: 's-retry', taskId: 't-retry', agent: 'agy', nativeSessionId: 'c1',
      status: 'working', statusSince: 1000, startedAt: 1000, exitCode: null, cols: 120, rows: 36,
    };
    const tail = composeLiveTail({
      session,
      blocks: [],
      activity: {
        sessionId: 's-retry',
        turnStartedAt: 1000,
        lastProgressAt: 2000,
        phase: 'error',
        summary: '网络连接异常，请求失败（第 3 次重试）',
        stepCount: 1,
        recentSteps: [],
        filesRead: [],
        filesWritten: [],
      },
      ptyExtract: null,
      now: 3000,
    });
    expect(tail).toMatchObject({
      phase: 'error',
      toolSummary: '网络连接异常，请求失败（第 3 次重试）',
      source: 'activity',
    });
  });

  it('claude: parses compact continuation summaries into compact divider blocks instead of user bubbles', () => {
    const compactText = 'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\n<system-reminder>\n<tools-used-before-summary>Bash, Edit, Read</tools-used-before-summary>\n</system-reminder>';
    const raw = jl(
      { type: 'user', timestamp: '2026-12-03T07:10:00Z', message: { content: '先看下日志' } },
      { type: 'assistant', timestamp: '2026-12-03T07:10:05Z', message: { content: [{ type: 'text', text: '已看完' }] } },
      { type: 'user', isCompactSummary: true, timestamp: '2026-12-03T07:19:00Z', message: { content: compactText } },
      { type: 'user', timestamp: '2026-12-03T07:20:00Z', message: { content: [{ type: 'text', text: compactText }] } },
      { type: 'user', timestamp: '2026-12-03T07:21:00Z', message: { content: '继续处理' } },
    );
    const { blocks } = parseStreamData('claude', raw);
    expect(blocks.map(b => b.kind)).toEqual(['user', 'assistant', 'compact', 'compact', 'user']);
    if (blocks[2].kind === 'compact') {
      expect(blocks[2].summary).toContain('This session is being continued');
      expect(blocks[2].at).toBe(Date.parse('2026-12-03T07:19:00Z'));
    }
    if (blocks[3].kind === 'compact') {
      expect(blocks[3].summary).toContain('tools-used-before-summary');
    }
    if (blocks[4].kind === 'user') {
      expect(blocks[4].text).toBe('继续处理');
    }
  });

  it('onSubagentHook marks USER_CANCELED Stop with fullyIdle=false as error instead of leaving subagent running', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-sub-cancel-'));
    dirs.push(dir);
    const parentTp = path.join(dir, 'transcript.jsonl');
    const subId = '11111111-2222-3333-4444-555555555555';
    fs.writeFileSync(parentTp, jl(
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-04T08:00:00Z', content: '<USER_REQUEST>\n跑子代理\n</USER_REQUEST>' },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-04T08:00:01Z',
        tool_calls: [{ id: 'c-sub', name: 'invoke_subagent', args: { TypeName: '"research"', Role: '"Code Researcher"', Prompt: '"inspect"' } }],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        tool_call_id: 'c-sub',
        created_at: '2026-12-04T08:00:02Z',
        content: `Created the following subagent: {"conversationId":"${subId}"}`,
      },
    ) + '\n');

    const task: Task = {
      id: 't-sub-cancel', projectId: 'p1', title: '子代理取消', prompt: '跑子代理', titleAuto: false,
      color: '#fff', agent: 'agy', sessionId: 's-sub-cancel', createdAt: 1000, phase: 'active', phaseSince: 1000,
    };
    const session: SessionInfo = {
      id: 's-sub-cancel', taskId: 't-sub-cancel', agent: 'agy', nativeSessionId: 'main-conv',
      status: 'working', statusSince: 1000, startedAt: 1000, exitCode: null, cols: 120, rows: 36, transcriptPath: parentTp,
    };
    const watcher = createStreamWatcher({
      getSession: id => (id === 's-sub-cancel' ? session : undefined),
      getTask: id => (id === 't-sub-cancel' ? task : undefined),
      getCards: () => [],
      getActivity: () => null,
      getPromptWait: () => null,
    });
    const sent: string[] = [];
    watcher.watch({ readyState: 1, send: d => sent.push(d) }, 's-sub-cancel');
    const tBase = Date.parse('2026-12-04T08:00:05Z');
    watcher.onSubagentHook('s-sub-cancel', 'PreInvocation', { conversationId: subId, modelName: 'gemini-4-neon-high' }, tBase);
    expect(JSON.parse(sent.at(-1)!).state.subagents?.[0]?.status).toBe('running');

    watcher.onSubagentHook('s-sub-cancel', 'Stop', {
      conversationId: subId,
      fullyIdle: false,
      continuationActive: false,
      error: '',
      terminationReason: 'USER_CANCELED',
    }, tBase + 1000);
    expect(JSON.parse(sent.at(-1)!).state.subagents?.[0]?.status).toBe('error');
  });
});

