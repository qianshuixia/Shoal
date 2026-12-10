import { describe, expect, it } from 'vitest';
import type { SessionStreamState } from '../../../shared/protocol.ts';
import { reconcileStreamState } from './reconcile.ts';

function sampleState(rev: number, tailText = 'hello'): SessionStreamState {
  return {
    sessionId: 's1',
    taskId: 't1',
    agent: 'agy',
    rev,
    blocks: [
      { id: 'u-1', kind: 'user', text: 'first prompt', at: 100 },
      {
        id: 'st-1',
        kind: 'step',
        thinking: 'inspecting',
        tools: [{ id: 'tc-1', name: 'read_file', summary: '读取 a.ts', status: 'done', files: ['a.ts'] }],
        active: false,
        at: 110,
      },
      { id: 'a-1', kind: 'assistant', text: tailText, model: 'gemini-4', at: 120 },
    ],
    todos: [{ title: 'step 1', status: 'done' }],
    subagents: [
      {
        id: 'sub-1',
        kind: 'subagent',
        name: 'gemini-reviewer',
        status: 'running',
        startedAt: 105,
        updatedAt: 115,
        files: ['a.ts'],
        recentSteps: [{ summary: '读取 a.ts', status: 'done', files: ['a.ts'] }],
      },
    ],
    live: null,
    prompt: null,
  };
}

describe('reconcileStreamState', () => {
  it('reuses unchanged historical block, todo, and subagent object references across WS refreshes', () => {
    const prev = sampleState(1, 'initial reply');
    const next = sampleState(2, 'updated reply');
    const merged = reconcileStreamState(prev, next);

    expect(merged.rev).toBe(2);
    expect(merged.blocks[0]).toBe(prev.blocks[0]);
    expect(merged.blocks[1]).toBe(prev.blocks[1]);
    expect(merged.blocks[2]).not.toBe(prev.blocks[2]);
    expect(merged.blocks[2]).toBe(next.blocks[2]);
    expect(merged.todos).toBe(prev.todos);
    expect(merged.subagents).toBe(prev.subagents);
  });

  it('reuses the entire blocks array reference when only live tail or rev changed', () => {
    const prev = sampleState(1, 'same');
    const next = sampleState(2, 'same');
    const merged = reconcileStreamState(prev, next);
    expect(merged.blocks).toBe(prev.blocks);
  });

  it('does not share references across different sessions', () => {
    const prev = sampleState(1, 'same');
    const other: SessionStreamState = { ...sampleState(1, 'same'), sessionId: 's2' };
    const merged = reconcileStreamState(prev, other);
    expect(merged).toBe(other);
    expect(merged.blocks[0]).toBe(other.blocks[0]);
  });

  it('reuses unchanged error blocks and updates when attempts or recovered changes', () => {
    const prev: SessionStreamState = {
      ...sampleState(1, 'ok'),
      blocks: [
        { id: 'u-1', kind: 'user', text: '继续', at: 100 },
        { id: 'e-1', kind: 'error', severity: 'error', summary: '网络连接异常，请求失败', detail: 'EOF', attempts: 2, at: 120 },
      ],
    };
    const sameNext: SessionStreamState = {
      ...prev,
      rev: 2,
      blocks: prev.blocks.map(b => ({ ...b })),
    };
    const mergedSame = reconcileStreamState(prev, sameNext);
    expect(mergedSame.blocks[1]).toBe(prev.blocks[1]);

    const retriedNext: SessionStreamState = {
      ...prev,
      rev: 3,
      blocks: [
        { id: 'u-1', kind: 'user', text: '继续', at: 100 },
        { id: 'e-1', kind: 'error', severity: 'error', summary: '网络连接异常，请求失败', detail: 'EOF', attempts: 3, at: 130 },
      ],
    };
    const mergedRetried = reconcileStreamState(prev, retriedNext);
    expect(mergedRetried.blocks[1]).not.toBe(prev.blocks[1]);
    expect(mergedRetried.blocks[1]).toBe(retriedNext.blocks[1]);
  });

  it('structurally shares unchanged bgTasks and updates when outputTail or status changes', () => {
    const prev: SessionStreamState = {
      ...sampleState(1, 'ok'),
      bgTasks: [
        { id: 'bg-1', kind: 'shell', name: '后台自检', status: 'running', summary: 'step 1', outputTail: 'step 1' },
      ],
    };
    const sameNext: SessionStreamState = {
      ...prev,
      rev: 2,
      bgTasks: [{ id: 'bg-1', kind: 'shell', name: '后台自检', status: 'running', summary: 'step 1', outputTail: 'step 1' }],
    };
    const mergedSame = reconcileStreamState(prev, sameNext);
    expect(mergedSame.bgTasks).toBe(prev.bgTasks);

    const updatedNext: SessionStreamState = {
      ...prev,
      rev: 3,
      bgTasks: [{ id: 'bg-1', kind: 'shell', name: '后台自检', status: 'running', summary: 'step 2', outputTail: 'step 1\nstep 2' }],
    };
    const mergedUpdated = reconcileStreamState(prev, updatedNext);
    expect(mergedUpdated.bgTasks).not.toBe(prev.bgTasks);
    expect(mergedUpdated.bgTasks?.[0].summary).toBe('step 2');

    // Changing only `recovered` MUST produce a new bgTasks reference so DockTray converges immediately.
    const errPrev: SessionStreamState = {
      ...prev,
      rev: 4,
      bgTasks: [{ id: 'bg-err', kind: 'shell', name: '脚本', status: 'error', exitCode: 1, updatedAt: 200 }],
    };
    const errRecovered: SessionStreamState = {
      ...errPrev,
      rev: 5,
      bgTasks: [{ id: 'bg-err', kind: 'shell', name: '脚本', status: 'error', exitCode: 1, recovered: true, updatedAt: 200 }],
    };
    const mergedRecovered = reconcileStreamState(errPrev, errRecovered);
    expect(mergedRecovered.bgTasks).not.toBe(errPrev.bgTasks);
    expect(mergedRecovered.bgTasks?.[0].recovered).toBe(true);
  });
});
