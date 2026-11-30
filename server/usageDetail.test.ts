import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentKind, Project, SessionInfo, Task } from '../shared/protocol.ts';
import { usageTotal } from '../shared/protocol.ts';
import { createUsage } from './usage.ts';
import type { UsageSource } from './usage.ts';
import { createUsageDetailAnalyzer, estimateTokens } from './usageDetail.ts';

let dir: string;
let src: { sessions: SessionInfo[]; tasks: Task[]; projects: Project[] };
const source: UsageSource = { sessions: () => src.sessions, tasks: () => src.tasks, projects: () => src.projects };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-usage-detail-'));
  src = { sessions: [], tasks: [], projects: [{ id: 'p1', name: '测试项目', path: dir, createdAt: 0 }] };
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const T0 = Date.parse('2026-11-28T10:00:00Z');
const MIN = 60_000;
const iso = (t: number) => new Date(t).toISOString();
const lines = (...v: unknown[]) => v.map(x => JSON.stringify(x) + '\n').join('');
const write = (name: string, text: string) => {
  const f = path.join(dir, name);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.appendFileSync(f, text);
  return f;
};
const hook = (sessionId: string, agent: AgentKind, at: number, payload: Record<string, unknown>) =>
  write('events.jsonl', lines({ kind: 'hook', sessionId, agent, event: 'UserPromptSubmit', at, payload }));

function addTask(id: string, title: string, sessionId: string, agent: AgentKind, startedAt: number, extra?: Partial<Task>) {
  src.tasks.push({
    id, projectId: 'p1', title, titleAuto: false, prompt: '', color: '#8baeda', agent, sessionId,
    createdAt: startedAt, phase: 'active', phaseSince: startedAt, ...extra,
  });
  src.sessions.push({
    id: sessionId, taskId: id, agent, nativeSessionId: null, status: 'working',
    statusSince: startedAt, startedAt, exitCode: null, cols: 80, rows: 24,
  });
}

describe('usageDetail', () => {
  it('estimates CJK and ASCII tokens sensibly', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('hello world')).toBeGreaterThan(0);
    // Chinese text has higher token-per-char density than ASCII
    expect(estimateTokens('这是一段中文提示词测试内容')).toBeGreaterThan(estimateTokens('abcdefghijkl'));
  });

  it('merges Claude multi-block messages, extracts system/tools shape, tracks subagents, and supports lazy content fetch', () => {
    addTask('t-claude', 'Claude 深度任务', 's1', 'claude', T0);
    const hugeToolResult = 'LOG_LINE '.repeat(6000); // ~54KB -> truncated inline + oversized tool output
    const f = write('claude/session.jsonl', lines(
      {
        type: 'api-request-shape',
        shapeHash: 'h1',
        shape: {
          system: [{ type: 'text', text: 'You are Claude Code.' }, { type: 'text', text: 'Project rules go here.' }],
          tools: [
            { name: 'Read', description: 'Read a file from disk', input_schema: { type: 'object', properties: { file_path: { type: 'string' } } } },
            { name: 'Bash', description: 'Run a shell command', input_schema: { type: 'object', properties: { command: { type: 'string' } } } },
          ],
        },
      },
      { type: 'user', timestamp: iso(T0 + 5_000), message: { content: '帮我检查一下日志报错' } },
      // Same Claude message split across 3 JSONL lines (thinking, tool_use, text)
      {
        type: 'assistant', timestamp: iso(T0 + 10_000), thinkingDurationMs: 1800,
        message: {
          id: 'msg-1', model: 'claude-opus-5-5', stop_reason: 'tool_use',
          usage: { input_tokens: 500, cache_creation_input_tokens: 15_000, cache_read_input_tokens: 0, output_tokens: 300, output_tokens_details: { thinking_tokens: 120 } },
          content: [{ type: 'thinking', thinking: '先读取报错日志文件。' }],
        },
      },
      {
        type: 'assistant', timestamp: iso(T0 + 10_100),
        message: {
          id: 'msg-1', model: 'claude-opus-5-5', stop_reason: 'tool_use',
          usage: { input_tokens: 500, cache_creation_input_tokens: 15_000, cache_read_input_tokens: 0, output_tokens: 300, output_tokens_details: { thinking_tokens: 120 } },
          content: [{ type: 'tool_use', id: 'tu-1', name: 'Read', input: { file_path: 'app.log' } }],
        },
      },
      {
        type: 'user', timestamp: iso(T0 + 11_000),
        message: { content: [{ type: 'tool_result', tool_use_id: 'tu-1', is_error: false, content: hugeToolResult }] },
      },
      {
        type: 'assistant', timestamp: iso(T0 + 15_000),
        message: {
          id: 'msg-2', model: 'claude-opus-5-5', stop_reason: 'end_turn',
          usage: { input_tokens: 200, cache_creation_input_tokens: 12_000, cache_read_input_tokens: 15_500, output_tokens: 180, output_tokens_details: { thinking_tokens: 40 } },
          content: [{ type: 'text', text: '日志分析完成，共发现 1 处异常。' }],
        },
      },
    ));
    // Subagent file
    write('claude/session/subagents/agent-a1.jsonl', lines(
      { type: 'user', timestamp: iso(T0 + 12_000), message: { content: '复核日志上下文' } },
      {
        type: 'assistant', timestamp: iso(T0 + 14_000),
        message: {
          id: 'sub-msg-1', model: 'claude-haiku-5-5',
          usage: { input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 60 },
          content: [{ type: 'text', text: '子代理复核通过。' }],
        },
      },
    ));
    hook('s1', 'claude', T0 + 1_000, { transcript_path: f, model: 'claude-opus-5-5' });

    const usage = createUsage({ stateDir: dir, source, now: () => T0 + 5 * MIN });
    const analyzer = createUsageDetailAnalyzer(usage);
    const detail = analyzer.getDetail('t-claude', null, null)!;

    expect(detail).not.toBeNull();
    expect(detail.steps).toHaveLength(3); // 2 main + 1 subagent (msg-1 merged into 1 step!)
    expect(detail.tracks).toHaveLength(2);
    expect(detail.tracks.some(t => t.kind === 'subagent')).toBe(true);
    expect(detail.total).toEqual({
      input: 800,
      output: 540,
      cacheRead: 16_500,
      cacheWrite: 27_000,
      reasoning: 160,
      requests: 3,
    });
    expect(usageTotal(detail.total)).toBe(usageTotal(detail.bucketTotal));

    // System asset extracted with explicit system prompt & 2 tool schemas
    expect(detail.systemAssets).toHaveLength(1);
    expect(detail.systemAssets[0].source).toBe('explicit');
    expect(detail.systemAssets[0].toolsCount).toBe(2);
    expect(detail.systemAssets[0].toolSchemas.map(t => t.name)).toContain('Read');

    // Step 1 has merged thinking + tool_use
    const s1 = detail.steps[0];
    expect(s1.reasoningTokens).toBe(120);
    expect(s1.reasoningAccuracy).toBe('exact');
    expect(s1.tools).toHaveLength(1);
    expect(s1.tools[0].name).toBe('Read');
    expect(s1.tools[0].resultChars).toBe(hugeToolResult.length);
    expect(s1.tools[0].amplifiedTokens).toBeGreaterThan(8_000);

    // Oversized tool output anomaly detected
    expect(detail.anomalies.some(a => a.code === 'oversized_tool_output')).toBe(true);

    // Lazy content loading works for truncated tool_result and rejects invalid refs
    const s2 = detail.steps.find(s => s.inputs.some(b => b.kind === 'tool_result'))!;
    const trBlock = s2.inputs.find(b => b.kind === 'tool_result')!;
    expect(trBlock.truncated).toBe(true);
    expect(trBlock.contentRef).toMatch(/^c_[0-9a-f]{16}$/);
    const fullContent = analyzer.getContent('t-claude', trBlock.contentRef!, null, null)!;
    expect(fullContent.text).toBe(hugeToolResult);
    expect(fullContent.nextOffset).toBeNull();
    expect(analyzer.getContent('t-claude', '../etc/passwd', null, null)).toBeNull();
  });

  it('parses Codex base_instructions, developer prompts, tool calls, deduplicates token_count, and detects cache miss spikes', () => {
    addTask('t-codex', 'Codex 排查', 's1', 'codex', T0);
    const f = write('codex/rollout-1.jsonl', lines(
      { timestamp: iso(T0 + 1_000), type: 'session_meta', payload: { context_window: 256_000, base_instructions: { text: 'System base instructions for Codex.' } } },
      { timestamp: iso(T0 + 1_500), type: 'turn_context', payload: { model: 'gpt-5.4-codex' } },
      { timestamp: iso(T0 + 2_000), type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Developer sandbox rules.' }] } },
      { timestamp: iso(T0 + 3_000), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '修复构建错误' }] } },
      { timestamp: iso(T0 + 5_000), type: 'response_item', payload: { type: 'reasoning', summary: [{ text: 'Checking package.json first.' }] } },
      { timestamp: iso(T0 + 5_100), type: 'response_item', payload: { type: 'function_call', call_id: 'c1', name: 'exec_command', arguments: '{"cmd":"npm test"}' } },
      {
        timestamp: iso(T0 + 5_200), type: 'token_usage_record',
        payload: { response_id: 'resp-1', usage: { input_tokens: 30_000, cached_input_tokens: 26_000, cache_write_input_tokens: 0, output_tokens: 300, reasoning_output_tokens: 180 } },
      },
      // Duplicate token_count emitted after token_usage_record -> must be ignored
      {
        timestamp: iso(T0 + 5_300), type: 'event_msg',
        payload: { type: 'token_count', info: { model_context_window: 256_000, last_token_usage: { input_tokens: 30_000, cached_input_tokens: 26_000, output_tokens: 300 } } },
      },
      { timestamp: iso(T0 + 6_000), type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: 'Exit code: 1\nError: broken' } },
      // Step 2: sudden cache miss spike (hit rate drops from 87% to 10%)
      { timestamp: iso(T0 + 15 * MIN), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '已定位并修复错误。' }] } },
      {
        timestamp: iso(T0 + 15 * MIN + 100), type: 'token_usage_record',
        payload: { response_id: 'resp-2', usage: { input_tokens: 40_000, cached_input_tokens: 4_000, cache_write_input_tokens: 0, output_tokens: 200, reasoning_output_tokens: 50 } },
      },
    ));
    hook('s1', 'codex', T0 + 500, { transcript_path: f, model: 'gpt-5.4-codex' });

    const usage = createUsage({ stateDir: dir, source, now: () => T0 + 20 * MIN });
    const analyzer = createUsageDetailAnalyzer(usage);
    const detail = analyzer.getDetail('t-codex', null, null)!;

    expect(detail.steps).toHaveLength(2);
    expect(detail.total).toEqual({
      input: 40_000, // (30000-26000) + (40000-4000)
      output: 500,
      cacheRead: 30_000,
      cacheWrite: 0,
      reasoning: 230,
      requests: 2,
    });
    expect(detail.systemAssets[0].source).toBe('explicit');
    expect(detail.systemAssets[0].systemChars).toBeGreaterThan(10);
    expect(detail.systemAssets[0].developerChars).toBeGreaterThan(10);
    expect(detail.steps[0].tools[0].status).toBe('error');
    expect(detail.anomalies.some(a => a.code === 'cache_miss_spike')).toBe(true);
  });

  it('infers Agy system baseline, estimates thinking split, detects tool retry loops, and degrades cleanly when files are missing', () => {
    addTask('t-agy', 'Agy 任务', 's1', 'agy', T0);
    const f = write('agy/conv-main/.system_generated/logs/transcript_full.jsonl', lines(
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: iso(T0 + 1_000), content: '<USER_REQUEST>\n分析性能问题\n</USER_REQUEST>\n<ADDITIONAL_METADATA>time=now</ADDITIONAL_METADATA>' },
      {
        step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(T0 + 5_000), model: 'gemini-4-neon-xhigh',
        input_tokens: 24_000, cache_read_tokens: 0, output_tokens: 500,
        thinking: '让我先运行命令排查。'.repeat(20),
        tool_calls: [{ id: 'tc1', name: 'run_command', args: { CommandLine: 'npm test' } }],
      },
      { step_index: 2, type: 'GENERIC', status: 'ERROR', created_at: iso(T0 + 6_000), tool_call_id: 'tc1', content: 'Command failed' },
      {
        step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(T0 + 10_000), model: 'gemini-4-neon-xhigh',
        input_tokens: 400, cache_read_tokens: 24_100, output_tokens: 200,
        tool_calls: [{ id: 'tc2', name: 'run_command', args: { CommandLine: 'npm test' } }],
      },
      { step_index: 4, type: 'GENERIC', status: 'ERROR', created_at: iso(T0 + 11_000), tool_call_id: 'tc2', content: 'Command failed' },
      {
        step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(T0 + 15_000), model: 'gemini-4-neon-xhigh',
        input_tokens: 400, cache_read_tokens: 24_500, output_tokens: 200,
        tool_calls: [{ id: 'tc3', name: 'run_command', args: { CommandLine: 'npm test' } }],
      },
      { step_index: 6, type: 'GENERIC', status: 'ERROR', created_at: iso(T0 + 16_000), tool_call_id: 'tc3', content: 'Command failed' },
      {
        step_index: 7, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(T0 + 20_000), model: 'gemini-4-neon-xhigh',
        input_tokens: 400, cache_read_tokens: 24_900, output_tokens: 300,
        content: '命令连续失败，建议检查依赖安装。',
      },
    ));
    hook('s1', 'agy', T0 + 500, { transcriptPath: f, modelName: 'gemini-4-neon-xhigh' });

    const usage = createUsage({ stateDir: dir, source, now: () => T0 + 5 * MIN });
    const analyzer = createUsageDetailAnalyzer(usage);
    const detail = analyzer.getDetail('t-agy', null, null)!;

    expect(detail.steps).toHaveLength(4);
    expect(detail.systemAssets[0].source).toBe('inferred');
    expect(detail.systemAssets[0].systemTokens).toBeGreaterThan(22_000);
    expect(detail.steps[0].reasoningTokens).toBeGreaterThan(0);
    expect(detail.steps[0].reasoningAccuracy).toBe('estimated');
    expect(detail.anomalies.some(a => a.code === 'heavy_system_baseline')).toBe(true);
    expect(detail.anomalies.some(a => a.code === 'tool_retry_loop')).toBe(true);
    expect(detail.toolStats[0]).toMatchObject({ name: 'run_command', calls: 3, errors: 3 });

    // Now delete transcript file -> graceful fallback to persisted bucketTotal
    fs.rmSync(f);
    const degraded = analyzer.getDetail('t-agy', null, null)!;
    expect(degraded.steps).toHaveLength(0);
    expect(degraded.transcriptCoverage.missingFiles).toBe(1);
    expect(degraded.total.requests).toBe(4);
    expect(degraded.tracks[0].fileMissing).toBe(true);
  });

  it('links delegated parent/child tasks and respects time-range filtering', () => {
    addTask('t-parent', '主任务', 'sp', 'agy', T0);
    addTask('t-child', '子评审', 'sc', 'codex', T0 + MIN, {
      delegation: { parentTaskId: 't-parent', brief: 'review', round: 1, createdAt: T0 + MIN, mode: 'review' },
    });
    const fp = write('agy/parent.jsonl', lines(
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(T0 + 2 * MIN), input_tokens: 1000, output_tokens: 100, content: 'step 1' },
      { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(T0 + 2 * 60 * MIN), input_tokens: 2000, output_tokens: 200, content: 'step 2' },
    ));
    const fc = write('codex/child.jsonl', lines(
      { timestamp: iso(T0 + 3 * MIN), type: 'token_usage_record', payload: { response_id: 'rc1', usage: { input_tokens: 500, cached_input_tokens: 0, output_tokens: 50 } } },
    ));
    hook('sp', 'agy', T0 + 1_000, { transcriptPath: fp, modelName: 'gemini-4-neon-high' });
    hook('sc', 'codex', T0 + MIN, { transcript_path: fc, model: 'gpt-5.4-codex' });

    const usage = createUsage({ stateDir: dir, source, now: () => T0 + 3 * 60 * MIN });
    const analyzer = createUsageDetailAnalyzer(usage);
    const parentAll = analyzer.getDetail('t-parent', null, null)!;
    expect(parentAll.steps).toHaveLength(2);
    expect(parentAll.relatedTasks).toHaveLength(1);
    expect(parentAll.relatedTasks[0]).toMatchObject({ taskId: 't-child', relation: 'child', mode: 'review' });

    const parentFirstHour = analyzer.getDetail('t-parent', T0, T0 + 60 * MIN)!;
    expect(parentFirstHour.steps).toHaveLength(1);
    expect(parentFirstHour.total.input).toBe(1000);
  });

  it('isolates shared transcripts across tasks so unowned prompts and content refs never leak', () => {
    addTask('t-a', '任务 A', 'sa', 'claude', T0);
    src.sessions[0].status = 'exited';
    addTask('t-b', '任务 B', 'sb', 'claude', T0 + 20 * MIN);
    const secretA = 'SECRET_FROM_TASK_A_'.repeat(300);
    const sharedFile = write('claude/shared.jsonl', lines(
      { type: 'user', timestamp: iso(T0 + MIN), message: { content: 'A turn 1' } },
      {
        type: 'assistant', timestamp: iso(T0 + 2 * MIN),
        message: { id: 'ma1', model: 'claude-opus-5-5', usage: { input_tokens: 100, output_tokens: 50 }, content: [{ type: 'text', text: 'A reply' }] },
      },
      // Task A leaves an unanswered long prompt before exiting
      { type: 'user', timestamp: iso(T0 + 3 * MIN), message: { content: secretA } },
      // Task B starts much later on the same file
      { type: 'user', timestamp: iso(T0 + 21 * MIN), message: { content: 'B turn 1' } },
      {
        type: 'assistant', timestamp: iso(T0 + 22 * MIN),
        message: { id: 'mb1', model: 'claude-opus-5-5', usage: { input_tokens: 200, output_tokens: 80 }, content: [{ type: 'text', text: 'B reply' }] },
      },
    ));
    hook('sa', 'claude', T0 + 10_000, { transcript_path: sharedFile });
    write('events.jsonl', lines({ kind: 'exit', sessionId: 'sa', agent: 'claude', exitCode: 0, at: T0 + 5 * MIN }));
    hook('sb', 'claude', T0 + 20 * MIN + 10_000, { transcript_path: sharedFile });

    const usage = createUsage({ stateDir: dir, source, now: () => T0 + 30 * MIN });
    const analyzer = createUsageDetailAnalyzer(usage);
    const detailB = analyzer.getDetail('t-b', null, null)!;
    expect(detailB.steps).toHaveLength(1);
    expect(detailB.steps[0].inputs.map(b => b.preview).join('\n')).not.toContain('SECRET_FROM_TASK_A');

    // Task A's secret content ref cannot be fetched under Task B even if known
    const detailA = analyzer.getDetail('t-a', null, null)!;
    expect(detailA.steps).toHaveLength(1);
    expect(detailB.steps[0].inputs.every(b => !b.contentRef)).toBe(true);
  });

  it('merges interleaved Claude message ids (A -> B -> A) and avoids double-counting Codex token_count before token_usage_record', () => {
    addTask('t-interleave', '交错消息', 's1', 'claude', T0);
    const cf = write('claude/interleave.jsonl', lines(
      {
        type: 'assistant', timestamp: iso(T0 + 1_000),
        message: { id: 'mA', model: 'claude-opus-5-5', usage: { input_tokens: 100, output_tokens: 10 }, content: [{ type: 'thinking', thinking: 'A think' }] },
      },
      {
        type: 'assistant', timestamp: iso(T0 + 2_000),
        message: { id: 'mB', model: 'claude-opus-5-5', usage: { input_tokens: 120, output_tokens: 20 }, content: [{ type: 'text', text: 'B text' }] },
      },
      {
        type: 'assistant', timestamp: iso(T0 + 3_000),
        message: { id: 'mA', model: 'claude-opus-5-5', usage: { input_tokens: 100, output_tokens: 95 }, content: [{ type: 'text', text: 'A final text' }] },
      },
    ));
    hook('s1', 'claude', T0 + 500, { transcript_path: cf });

    addTask('t-cx-order', 'Codex 反序', 's2', 'codex', T0);
    const xf = write('codex/reverse.jsonl', lines(
      { timestamp: iso(T0 + 1_000), type: 'turn_context', payload: { model: 'gpt-5.4-codex' } },
      // token_count arrives BEFORE token_usage_record for the same response
      {
        timestamp: iso(T0 + 2_000), type: 'event_msg',
        payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 500, cached_input_tokens: 100, output_tokens: 40 }, total_token_usage: { total_tokens: 540 } } },
      },
      {
        timestamp: iso(T0 + 2_100), type: 'token_usage_record',
        payload: { response_id: 'r1', usage: { input_tokens: 500, cached_input_tokens: 100, output_tokens: 40 } },
      },
    ));
    hook('s2', 'codex', T0 + 500, { transcript_path: xf });

    const usage = createUsage({ stateDir: dir, source, now: () => T0 + 5 * MIN });
    const analyzer = createUsageDetailAnalyzer(usage);
    const dClaude = analyzer.getDetail('t-interleave', null, null)!;
    expect(dClaude.steps).toHaveLength(2);
    const stepA = dClaude.steps.find(s => s.outputs.some(o => o.preview.includes('A final text')))!;
    expect(stepA).toBeDefined();
    expect(stepA.counts.output).toBe(95);

    const dCodex = analyzer.getDetail('t-cx-order', null, null)!;
    expect(dCodex.steps).toHaveLength(1);
    expect(dCodex.total.requests).toBe(1);
    expect(dCodex.total.input).toBe(400);
  });

  it('paginates >512KB content losslessly, preserves full total on partial missing files, classifies Agy forked workers as subagent, and stops amplification on compaction', () => {
    addTask('t-long', '超长与缺失', 's1', 'claude', T0);
    const mega = 'X'.repeat(520_000) + 'END_OF_MEGA';
    const f1 = write('claude/f1.jsonl', lines(
      { type: 'user', timestamp: iso(T0 + 1_000), message: { content: 'go' } },
      {
        type: 'assistant', timestamp: iso(T0 + 2_000),
        message: { id: 'p1', model: 'claude-opus-5-5', usage: { input_tokens: 100, output_tokens: 20 }, content: [{ type: 'tool_use', id: 'tu1', name: 'Read', input: {} }] },
      },
      { type: 'user', timestamp: iso(T0 + 3_000), message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: mega }] } },
      {
        type: 'assistant', timestamp: iso(T0 + 4_000),
        message: { id: 'p2', model: 'claude-opus-5-5', usage: { input_tokens: 140_000, output_tokens: 30 }, content: [{ type: 'text', text: 'big ctx' }] },
      },
      // Context shrinks drastically on step 3 (compaction): amplification must stop before step 3
      {
        type: 'assistant', timestamp: iso(T0 + 5_000),
        message: { id: 'p3', model: 'claude-opus-5-5', usage: { input_tokens: 100, output_tokens: 10 }, content: [{ type: 'text', text: 'after compact' }] },
      },
    ));
    const f2 = write('claude/f1/subagents/agent-deleted.jsonl', lines(
      {
        type: 'assistant', timestamp: iso(T0 + 6_000),
        message: { id: 'psub1', model: 'claude-haiku-5-5', usage: { input_tokens: 500, output_tokens: 50, output_tokens_details: { thinking_tokens: 25 } }, content: [{ type: 'text', text: 'sub' }] },
      },
    ));
    hook('s1', 'claude', T0 + 500, { transcript_path: f1 });

    // Agy forked worker test
    addTask('t-fork', 'Agy Forked Worker', 's2', 'agy', T0);
    const MAIN_ID = 'ae1cac0a-c6a3-47d3-968f-06ba2f139408';
    const FORK_ID = '55555555-5555-4555-8555-555555555555';
    const mainAgy = write(`agy/brain/${MAIN_ID}/.system_generated/logs/transcript_full.jsonl`, lines(
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: iso(T0 + 1_000), content: '<USER_REQUEST>主任务</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(T0 + 2_000), input_tokens: 1000, output_tokens: 100, content: '已派发' },
    ));
    const forkedAgy = write(`agy/brain/${FORK_ID}/.system_generated/logs/transcript_full.jsonl`, lines(
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: iso(T0 + 1_000), content: '<USER_REQUEST>主任务</USER_REQUEST>' },
      { step_index: 1, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: iso(T0 + 2_000), content: `[Message] sender=${MAIN_ID} content=You have just started.` },
      { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(T0 + 3_000), input_tokens: 800, output_tokens: 80, content: 'worker 完成' },
    ));
    hook('s2', 'agy', T0 + 500, { transcriptPath: mainAgy, modelName: 'gemini-4-neon-high' });
    hook('s2', 'agy', T0 + 2_500, { transcriptPath: forkedAgy, modelName: 'gemini-4-hydrogen-medium' });

    const usage = createUsage({ stateDir: dir, source, now: () => T0 + 10 * MIN });
    usage.scan(); // persists f2 into buckets before deleting f2
    fs.rmSync(f2);

    const analyzer = createUsageDetailAnalyzer(usage);
    const dLong = analyzer.getDetail('t-long', null, null)!;
    // Partial missing file -> total keeps authoritative bucketTotal (4 reqs), parsedTotal keeps 3 reqs
    expect(dLong.transcriptCoverage.missingFiles).toBe(1);
    expect(dLong.total.requests).toBe(4);
    expect(dLong.parsedTotal.requests).toBe(3);

    // Amplification stopped at compaction step 3 (carriedSteps = 1, not 2)
    const trBlock = dLong.steps[1].inputs.find(b => b.kind === 'tool_result')!;
    expect(trBlock.amplifiedTokens).toBe(trBlock.estimatedTokens);

    // Lossless pagination reads all 520,011 chars including END_OF_MEGA
    const p1 = analyzer.getContent('t-long', trBlock.contentRef!, null, null, 0, 512_000)!;
    expect(p1.truncated).toBe(true);
    expect(p1.nextOffset).toBe(512_000);
    const p2 = analyzer.getContent('t-long', trBlock.contentRef!, null, null, p1.nextOffset!, 512_000)!;
    expect(p2.truncated).toBe(false);
    expect(p2.nextOffset).toBeNull();
    expect(p1.text + p2.text).toBe(mega);

    // Agy forked worker classified as subagent
    const dFork = analyzer.getDetail('t-fork', null, null)!;
    expect(dFork.tracks).toHaveLength(2);
    expect(dFork.tracks.filter(t => t.kind === 'main')).toHaveLength(1);
    expect(dFork.tracks.filter(t => t.kind === 'subagent')).toHaveLength(1);
    expect(dFork.breakdown.some(b => b.key === 'subagents')).toBe(true);
  });

  it('prevents cross-task system-asset leaks, handles mixed Codex legacy+record rollouts, keeps Agy main sessions receiving subagent replies as main, and reads overflow content on demand', () => {
    // 1. Shared Codex & Claude files must not leak Task A's system/developer/shape assets to Task B
    addTask('t-cx-a', 'Codex A', 'scxa', 'codex', T0);
    src.sessions[0].status = 'exited';
    addTask('t-cx-b', 'Codex B', 'scxb', 'codex', T0 + 20 * MIN);
    const sharedCodex = write('codex/shared-sys.jsonl', lines(
      { timestamp: iso(T0 + 1_000), type: 'session_meta', payload: { base_instructions: { text: 'SECRET_SYS_A' } } },
      { timestamp: iso(T0 + 1_500), type: 'turn_context', payload: { model: 'gpt-5.4-codex', user_instructions: 'SECRET_USER_INSTR_A' } },
      { timestamp: iso(T0 + 2_000), type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'SECRET_DEV_A' }] } },
      { timestamp: iso(T0 + 3_000), type: 'token_usage_record', payload: { response_id: 'ra1', usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20 } } },
      { timestamp: iso(T0 + 21 * MIN), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'B prompt' }] } },
      { timestamp: iso(T0 + 22 * MIN), type: 'token_usage_record', payload: { response_id: 'rb1', usage: { input_tokens: 200, cached_input_tokens: 0, output_tokens: 30 } } },
    ));
    hook('scxa', 'codex', T0 + 500, { transcript_path: sharedCodex });
    write('events.jsonl', lines({ kind: 'exit', sessionId: 'scxa', agent: 'codex', exitCode: 0, at: T0 + 5 * MIN }));
    hook('scxb', 'codex', T0 + 20 * MIN + 500, { transcript_path: sharedCodex });

    // Shared Claude file with untimestamped api-request-shape
    addTask('t-cl-a', 'Claude A', 'scla', 'claude', T0);
    src.sessions.at(-1)!.status = 'exited';
    addTask('t-cl-b', 'Claude B', 'sclb', 'claude', T0 + 20 * MIN);
    const sharedClaude = write('claude/shared-shape.jsonl', lines(
      { type: 'api-request-shape', shapeHash: 's1', shape: { system: [{ type: 'text', text: 'SECRET_CLAUDE_SHAPE_A' }] } },
      { type: 'assistant', timestamp: iso(T0 + 2_000), message: { id: 'ca1', model: 'claude-opus-5-5', usage: { input_tokens: 50, output_tokens: 10 }, content: [{ type: 'text', text: 'a' }] } },
      { type: 'assistant', timestamp: iso(T0 + 21 * MIN), message: { id: 'cb1', model: 'claude-opus-5-5', usage: { input_tokens: 60, output_tokens: 15 }, content: [{ type: 'text', text: 'b' }] } },
    ));
    hook('scla', 'claude', T0 + 500, { transcript_path: sharedClaude });
    write('events.jsonl', lines({ kind: 'exit', sessionId: 'scla', agent: 'claude', exitCode: 0, at: T0 + 5 * MIN }));
    hook('sclb', 'claude', T0 + 20 * MIN + 500, { transcript_path: sharedClaude });

    // 2. Mixed Codex rollout (legacy token_count + independent token_usage_record) & legacy mentioning "token_usage_record" in user text
    addTask('t-cx-mix', 'Codex 混合', 'scxmix', 'codex', T0);
    const mixCodex = write('codex/mixed.jsonl', lines(
      { timestamp: iso(T0 + 1_000), type: 'turn_context', payload: { model: 'gpt-5' } },
      { timestamp: iso(T0 + 2_000), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Explain "token_usage_record" format' }] } },
      { timestamp: iso(T0 + 3_000), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'old reply' }] } },
      { timestamp: iso(T0 + 3_100), type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 300, cached_input_tokens: 0, output_tokens: 20 }, total_token_usage: { total_tokens: 320 } } } },
      { timestamp: iso(T0 + 2 * MIN), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'second turn' }] } },
      { timestamp: iso(T0 + 2 * MIN + 2_000), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'new reply' }] } },
      { timestamp: iso(T0 + 2 * MIN + 2_100), type: 'token_usage_record', payload: { response_id: 'mix-r2', usage: { input_tokens: 500, cached_input_tokens: 200, output_tokens: 40 } } },
    ));
    hook('scxmix', 'codex', T0 + 500, { transcript_path: mixCodex });

    // 3. Agy main session receiving early subagent SYSTEM_MESSAGE reply must remain kind='main'
    addTask('t-agy-reply', 'Agy 主会话收回报', 'sagyrep', 'agy', T0);
    const MAIN_R = '11111111-1111-4111-8111-111111111111';
    const SUB_R = '22222222-2222-4222-8222-222222222222';
    const mainRepFile = write(`agy/brain/${MAIN_R}/.system_generated/logs/transcript_full.jsonl`, lines(
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: iso(T0 + 1_000), content: '<USER_REQUEST>主流程</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(T0 + 2_000), input_tokens: 1000, output_tokens: 100, tool_calls: [{ id: 'c1', name: 'invoke_subagent', args: {} }] },
      { step_index: 2, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: iso(T0 + 3_000), content: `[Message] sender=${SUB_R} content=Subagent finished.` },
      { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(T0 + 4_000), input_tokens: 200, cache_read_tokens: 1000, output_tokens: 80, content: '收到子代理汇报' },
    ));
    const subRepFile = write(`agy/brain/${SUB_R}/.system_generated/logs/transcript_full.jsonl`, lines(
      { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: iso(T0 + 2_500), content: `[Message] sender=${MAIN_R} content=Do audit` },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(T0 + 2_900), input_tokens: 400, output_tokens: 50, content: 'Done' },
    ));
    hook('sagyrep', 'agy', T0 + 500, { transcriptPath: mainRepFile, modelName: 'gemini-4-neon-high' });
    hook('sagyrep', 'agy', T0 + 2_600, { transcriptPath: subRepFile, modelName: 'gemini-4-hydrogen-medium' });

    // 4. Vault overflow (>4MB) resolves content on demand from disk without dropping tail
    addTask('t-overflow', '大正文溢回读', 'sov', 'claude', T0);
    const big1 = 'A'.repeat(2_500_000) + '_TAIL_1';
    const big2 = 'B'.repeat(2_500_000) + '_TAIL_2';
    const ovFile = write('claude/overflow.jsonl', lines(
      { type: 'user', timestamp: iso(T0 + 1_000), message: { content: big1 } },
      { type: 'assistant', timestamp: iso(T0 + 2_000), message: { id: 'ov1', model: 'claude-opus-5-5', usage: { input_tokens: 100, output_tokens: 10 }, content: [{ type: 'text', text: 'ok1' }] } },
      { type: 'user', timestamp: iso(T0 + 3_000), message: { content: big2 } },
      { type: 'assistant', timestamp: iso(T0 + 4_000), message: { id: 'ov2', model: 'claude-opus-5-5', usage: { input_tokens: 100, output_tokens: 10 }, content: [{ type: 'text', text: 'ok2' }] } },
    ));
    hook('sov', 'claude', T0 + 500, { transcript_path: ovFile });

    const usage = createUsage({ stateDir: dir, source, now: () => T0 + 30 * MIN });
    const analyzer = createUsageDetailAnalyzer(usage);

    const dCxB = analyzer.getDetail('t-cx-b', null, null)!;
    expect(dCxB.systemAssets).toHaveLength(0);
    expect(JSON.stringify(dCxB)).not.toContain('SECRET_SYS_A');
    expect(JSON.stringify(dCxB)).not.toContain('SECRET_USER_INSTR_A');
    expect(JSON.stringify(dCxB)).not.toContain('SECRET_DEV_A');

    const dClB = analyzer.getDetail('t-cl-b', null, null)!;
    expect(dClB.systemAssets).toHaveLength(0);
    expect(JSON.stringify(dClB)).not.toContain('SECRET_CLAUDE_SHAPE_A');

    const dMix = analyzer.getDetail('t-cx-mix', null, null)!;
    expect(dMix.steps).toHaveLength(2);
    expect(dMix.steps[0].outputs.some(o => o.preview.includes('old reply'))).toBe(true);
    expect(dMix.steps[1].outputs.some(o => o.preview.includes('new reply'))).toBe(true);

    const dRep = analyzer.getDetail('t-agy-reply', null, null)!;
    expect(dRep.tracks.filter(t => t.kind === 'main')).toHaveLength(1);
    expect(dRep.tracks.filter(t => t.kind === 'subagent')).toHaveLength(1);

    const dOv = analyzer.getDetail('t-overflow', null, null)!;
    const ref2 = dOv.steps[1].inputs[0].contentRef!;
    const tailChunk = analyzer.getContent('t-overflow', ref2, null, null, 2_500_000, 1000)!;
    expect(tailChunk.text).toBe('_TAIL_2');
    expect(tailChunk.nextOffset).toBeNull();
  });
});
