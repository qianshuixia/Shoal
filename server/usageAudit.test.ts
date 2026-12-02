import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Project, SessionInfo, Task } from '../shared/protocol.ts';
import { delegationResultText, extractDeliverySummary, usageTotal } from '../shared/protocol.ts';
import { buildDeterministicCheckpointCard, relayPrompt } from './handoff.ts';
import { createUsage, findCodexSubagentFiles } from './usage.ts';
import type { UsageSource } from './usage.ts';
import { createUsageDetailAnalyzer, estimatePayloadWithMedia, USAGE_DETAIL_DETECTOR_VERSION } from './usageDetail.ts';
import { createUsageAudit } from './usageAudit.ts';

const T0 = Date.UTC(2026, 11, 1, 10, 0, 0);
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const lines = (...objs: unknown[]) => objs.map(o => JSON.stringify(o)).join('\n') + '\n';

describe('Phase 1 calibrated diagnostics, Codex subagent discovery & incremental usageAudit', () => {
  let dir: string;
  let tasks: Task[];
  let sessions: SessionInfo[];
  let projects: Project[];
  let source: UsageSource;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-audit-'));
    tasks = [];
    sessions = [];
    projects = [
      { id: 'p1', name: 'ProjectOne', path: path.join(dir, 'p1'), createdAt: T0 },
      { id: 'p2', name: 'ProjectTwo', path: path.join(dir, 'p2'), createdAt: T0 },
    ];
    source = { tasks: () => tasks, sessions: () => sessions, projects: () => projects };
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const write = (rel: string, content: string) => {
    const f = path.join(dir, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, content);
    return f;
  };

  const hook = (sessionId: string, agent: 'claude' | 'codex' | 'agy', at: number, payload: Record<string, unknown>) => {
    fs.appendFileSync(path.join(dir, 'events.jsonl'), `${JSON.stringify({ kind: 'hook', sessionId, agent, event: 'SessionStart', at, payload })}\n`);
  };

  const addTask = (id: string, projectId: string, title: string, sessionId: string, agent: 'claude' | 'codex' | 'agy', at: number) => {
    tasks.push({ id, projectId, title, titleAuto: false, prompt: title, color: '#888', agent, sessionId, createdAt: at, phase: 'active', phaseSince: at });
    sessions.push({ id: sessionId, taskId: id, agent, status: 'idle', statusSince: at, startedAt: at, exitCode: null, nativeSessionId: null, cols: 80, rows: 24 });
  };

  it('discovers Codex native subagent rollouts by parent_thread_id and calibrates base64 view_image payloads', () => {
    const parentUuid = '01a190b7-3f53-7840-a7ac-e31e55c991cc';
    const subUuid = '01a190b9-27d3-7011-8f94-5ee40bacdd30';
    const b64Png = `data:image/png;base64,${'A'.repeat(200_000)}`;

    const parentFile = write(`codex/2026/12/01/rollout-2026-12-01T10-00-00-${parentUuid}.jsonl`, lines(
      { timestamp: iso(T0), type: 'session_meta', payload: { id: parentUuid, cwd: dir } },
      { timestamp: iso(T0 + 1_000), type: 'turn_context', payload: { model: 'gpt-5.4-codex' } },
      { timestamp: iso(T0 + 2_000), type: 'response_item', payload: { type: 'function_call', call_id: 'c1', name: 'view_image', arguments: '{"path":"a.png"}' } },
      {
        timestamp: iso(T0 + 3_000), type: 'response_item',
        payload: { type: 'function_call_output', call_id: 'c1', output: JSON.stringify([{ type: 'input_image', image_url: b64Png }]) },
      },
      {
        timestamp: iso(T0 + 4_000), type: 'token_usage_record',
        payload: { response_id: 'r-parent-1', usage: { input_tokens: 12_000, cached_input_tokens: 9_000, output_tokens: 300 } },
      },
    ));

    const subFile = write(`codex/2026/12/01/rollout-2026-12-01T10-01-00-${subUuid}.jsonl`, lines(
      {
        timestamp: iso(T0 + 10_000), type: 'session_meta',
        payload: { id: subUuid, parent_thread_id: parentUuid, source: { subagent: { thread_spawn: { parent_thread_id: parentUuid, agent_role: 'explorer' } } } },
      },
      { timestamp: iso(T0 + 11_000), type: 'turn_context', payload: { model: 'gpt-5.4-codex' } },
      {
        timestamp: iso(T0 + 12_000), type: 'token_usage_record',
        payload: { response_id: 'r-sub-1', usage: { input_tokens: 20_000, cached_input_tokens: 16_000, output_tokens: 500 } },
      },
    ));

    expect(findCodexSubagentFiles(parentFile)).toEqual([path.resolve(subFile)]);

    // Base64 media estimation should be ~1.2K tokens, NOT ~54K text tokens
    const pm = estimatePayloadWithMedia(JSON.stringify([{ type: 'input_image', image_url: b64Png }]));
    expect(pm.mediaCount).toBe(1);
    expect(pm.tokens).toBeLessThan(2_000);

    addTask('t-cx', 'p1', 'Codex Subagent Task', 's-cx', 'codex', T0);
    hook('s-cx', 'codex', T0 + 500, { transcript_path: parentFile });

    const usage = createUsage({ stateDir: dir, source, now: () => T0 + 5 * MIN });
    usage.scan();
    const rep = usage.report(null, null);
    // Both parent (12,300) and subagent (20,500) must be attributed to t-cx
    expect(usageTotal(rep.total)).toBe(32_800);

    const detail = createUsageDetailAnalyzer(usage).getDetail('t-cx', null, null)!;
    expect(detail.detectorVersion).toBe(USAGE_DETAIL_DETECTOR_VERSION);
    expect(detail.tracks).toHaveLength(2);
    expect(detail.tracks.some(t => t.kind === 'subagent' && t.label.includes('explorer'))).toBe(true);
    // view_image should NOT trigger oversized_tool_output now that base64 is stripped
    expect(detail.anomalies.some(a => a.code === 'oversized_tool_output')).toBe(false);
  });

  it('calibrates tool_retry_loop (no same-prefix cd or update_steps false positives) and strips agy SYSTEM_MESSAGE subagent boilerplate', async () => {
    // 1. Claude task with 4 DIFFERENT Bash commands sharing the exact same long `cd /very/long/path...` prefix -> MUST NOT flag tool_retry_loop
    addTask('t-noloop', 'p1', 'Different Bash Cmds', 's-cl', 'claude', T0);
    const prefix = 'cd /h/h5-game/GMGame/GMGameClient/src/features/combat && ';
    const clSteps: unknown[] = [];
    for (let i = 0; i < 4; i++) {
      clSteps.push({
        type: 'assistant', timestamp: iso(T0 + (i * 2 + 1) * 1000),
        message: {
          id: `m-${i}`, model: 'claude-opus-5-5',
          usage: { input_tokens: 500, cache_read_input_tokens: 10_000, output_tokens: 100 },
          content: [{ type: 'tool_use', id: `tu-${i}`, name: 'Bash', input: { command: `${prefix}echo step_${i}` } }],
        },
      });
      clSteps.push({
        type: 'user', timestamp: iso(T0 + (i * 2 + 2) * 1000),
        message: { content: [{ type: 'tool_result', tool_use_id: `tu-${i}`, content: `step_${i} ok` }] },
      });
    }
    const cf = write('claude/noloop.jsonl', lines(...clSteps));
    hook('s-cl', 'claude', T0 + 200, { transcript_path: cf });

    // 2. Agy subagent whose SYSTEM_MESSAGE starts with boilerplate "The following is a <SYSTEM_MESSAGE> not actually sent..."
    addTask('t-agy', 'p2', 'Agy Subagent Boilerplate', 's-agy', 'agy', T0);
    const agySub = write('agy/brain/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/.system_generated/logs/transcript_full.jsonl', lines(
      {
        type: 'SYSTEM_MESSAGE', step_index: 0, created_at: iso(T0 + 1_000),
        content: 'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-01T00:00:00Z sender=11111111-2222-3333-4444-555555555555 content=Codebase Reviewer: audit auth flow\n</SYSTEM_MESSAGE>',
      },
      {
        type: 'PLANNER_RESPONSE', step_index: 1, created_at: iso(T0 + 2_000),
        input_tokens: 2_000, cache_read_tokens: 10_000, output_tokens: 200, content: 'done',
      },
    ));
    hook('s-agy', 'agy', T0 + 300, { transcriptPath: agySub });

    const usage = createUsage({ stateDir: dir, source, now: () => T0 + 5 * MIN });
    usage.scan();
    const analyzer = createUsageDetailAnalyzer(usage);

    const dClaude = analyzer.getDetail('t-noloop', null, null)!;
    expect(dClaude.anomalies.some(a => a.code === 'tool_retry_loop')).toBe(false);

    const dAgy = analyzer.getDetail('t-agy', null, null)!;
    expect(dAgy.tracks[0].label).toContain('Codebase Reviewer');
    expect(dAgy.tracks[0].label).not.toContain('The following is');

    // 3. usageAudit incremental cache & project isolation
    const audit = createUsageAudit({ stateDir: dir, usage, usageDetail: analyzer, now: () => T0 + 5 * MIN });
    const p1Audit = await audit.queryAsync({ days: 7, projectId: 'p1', projectName: 'ProjectOne' });
    expect(p1Audit.totalTasks).toBe(1);
    expect(p1Audit.analyzedTasks).toBe(1);
    expect(p1Audit.projectId).toBe('p1');
    expect(fs.existsSync(path.join(dir, 'usage-audit-cache.json'))).toBe(true);
  });

  it('delegationResultText appends a concise 1-line real telemetry bill when metrics are supplied', () => {
    const text = delegationResultText(
      {
        id: '12345678-abcd', title: 'Audit', agent: 'codex', round: 1,
        metrics: { durationMs: 125_000, totalTokens: 8_700_000, uncachedTokens: 420_000, cacheWriteTokens: 0, peakContextTokens: 198_000, contextWindowSize: 400_000 },
      },
      '全部完成',
    );
    expect(text).toContain('[实测账单：耗时 2m5s · 消耗 8.7M tok · 未缓存/写 420K · 峰值上下文 198K (50%)]');
  });

  it('Execution Delivery Summary Protocol collapses >10K execution replies ONLY when ## 交付摘要 exists, and NEVER truncates review/plan', () => {
    const hugeDetail = '详细排查日志与改动细节。'.repeat(1200);
    const withSummary = `## 交付摘要\n已完成 Auth 中间件改造并跑通 18 项单测。\n\n## 详细报告\n${hugeDetail}`;
    expect(extractDeliverySummary(withSummary)).toContain('已完成 Auth 中间件改造');

    // 1. Execution task > 10K WITH ## 交付摘要 + roundReplyFile -> collapses cleanly with archive pointer
    const collapsed = delegationResultText(
      { id: '12345678-abcd', title: 'Exec', agent: 'codex', round: 2, roundReplyFile: 'C:/state/collab/p1/turns/12345678-r2.md' },
      withSummary,
    );
    expect(collapsed).toContain('## 交付摘要');
    expect(collapsed).toContain('12345678-r2.md');
    expect(collapsed.length).toBeLessThan(2_500);

    // 2. Execution task > 10K WITHOUT ## 交付摘要 -> falls back to FULL text
    const noSummary = `## 详细报告\n${hugeDetail}`;
    const fullExec = delegationResultText(
      { id: '12345678-abcd', title: 'ExecNoSum', agent: 'codex', round: 2, roundReplyFile: 'C:/state/collab/p1/turns/12345678-r2.md' },
      noSummary,
    );
    expect(fullExec.length).toBeGreaterThan(10_000);

    // 3. --review and --plan NEVER truncate even if > 10K and containing ## 交付摘要
    const reviewFull = delegationResultText(
      { id: '12345678-abcd', title: 'Rev', agent: 'agy', round: 1, mode: 'review', roundReplyFile: 'C:/state/collab/p1/turns/12345678-r1.md' },
      `结论：FAIL\n## 交付摘要\n只看开头会漏掉中间阻塞项\n## BLOCKING\n${hugeDetail}\nBLOCKING_MIDDLE_MARKER`,
    );
    expect(reviewFull).toContain('BLOCKING_MIDDLE_MARKER');
    expect(reviewFull.length).toBeGreaterThan(10_000);

    const planFull = delegationResultText(
      { id: '12345678-abcd', title: 'Plan', agent: 'claude', round: 1, mode: 'plan', roundReplyFile: 'C:/state/collab/p1/turns/12345678-r1.md' },
      withSummary,
    );
    expect(planFull.length).toBeGreaterThan(10_000);
  });

  it('builds deterministic checkpoint cards with milestone checkpoints, delegated children & pending inputs, and tracks audit signature lifecycle + regression', async () => {
    const task: Task = {
      id: 't-rel', projectId: 'p1', title: '长跑任务', titleAuto: false, prompt: '实现完整支付闭环',
      color: '#888', agent: 'agy', sessionId: 's1', createdAt: T0, phase: 'active', phaseSince: T0,
    };
    const cpCard = buildDeterministicCheckpointCard({
      task,
      cwd: dir,
      cards: [
        { id: 'c1', taskId: 't-rel', sessionId: 's1', kind: 'handoff', body: 'R7 序章开场战已完成并通过单测', createdAt: T0 + 1_000, meta: { from: 'agy', to: 'agy', checkpoint: true } },
        { id: 'c2', taskId: 't-rel', sessionId: 's1', kind: 'result', body: '已修复边界用例', createdAt: T0 + 2_000 },
      ],
      turns: [],
      transcriptPath: 'C:/logs/old.jsonl',
      children: [{ title: 'R7 评审', agent: 'codex', round: 1, state: '已通过', replyFile: 'C:/turns/r7-r1.md', preview: '结论：PASS' }],
      note: '下一阶段推进 R8',
      pendingInputs: ['顺便核查一下日志路径'],
    });
    expect(cpCard).toContain('实现完整支付闭环');
    expect(cpCard).toContain('R7 序章开场战已完成并通过单测');
    expect(cpCard).toContain('C:/turns/r7-r1.md');
    expect(cpCard).toContain('顺便核查一下日志路径');
    expect(cpCard).toContain('下一阶段推进 R8');
    const prompt = relayPrompt(task, cpCard, { transcriptPath: 'C:/logs/old.jsonl' });
    expect(prompt).toContain('C:/logs/old.jsonl');
    expect(prompt).toContain('切勿整份读入');

    // Verify usageAudit setAction & regression-after-resolve tracking
    addTask('t-reg', 'p1', 'Cache Drop Task', 's-reg', 'agy', T0);
    const agyFile = write('agy/brain/bbbbbbbb-cccc-dddd-eeee-ffffffffffff/.system_generated/logs/transcript_full.jsonl', lines(
      { type: 'PLANNER_RESPONSE', step_index: 1, created_at: iso(T0 + 1_000), input_tokens: 2_000, cache_read_tokens: 48_000, output_tokens: 200, content: 'step 1' },
      { type: 'PLANNER_RESPONSE', step_index: 2, created_at: iso(T0 + 10 * MIN), input_tokens: 45_000, cache_read_tokens: 5_000, output_tokens: 200, content: 'step 2' },
    ));
    hook('s-reg', 'agy', T0 + 500, { transcriptPath: agyFile });
    const usage = createUsage({ stateDir: dir, source, now: () => T0 + 12 * MIN });
    usage.scan();
    const analyzer = createUsageDetailAnalyzer(usage);
    const audit = createUsageAudit({ stateDir: dir, usage, usageDetail: analyzer, now: () => T0 + 2 * MIN });
    const r1 = await audit.queryAsync({ days: 7, projectId: 'p1' });
    const sig = r1.anomalyGroups.find(g => g.code === 'cache_miss_spike')!.signature;
    expect(sig).toBe('cache_miss_spike:agy:ttl_gap');

    // Mark resolved at T0 + 2m -> task ended at T0 + 10m > resolvedAt -> flags regressedAfterResolve!
    audit.setAction({ signature: sig, status: 'resolved', note: '已优化' });
    const r2 = await audit.queryAsync({ days: 7, projectId: 'p1' });
    const grp = r2.anomalyGroups.find(g => g.signature === sig)!;
    expect(grp.action?.status).toBe('resolved');
    expect(grp.regressedAfterResolve).toBe(true);
  });
});
