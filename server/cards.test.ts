import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { capBody, isAgyTranscriptTerminalError, lastReply, readAgyCompletedTurnReply } from './cards.ts';
import { CARD_MAX } from '../shared/protocol.ts';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-cards-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const step = (o: object) => JSON.stringify({ step_index: 1, source: 'MODEL', status: 'DONE', ...o });

describe('lastReply', () => {
  it('reads last_assistant_message for claude, codex and fake', () => {
    for (const a of ['claude', 'codex', 'fake'] as const) expect(lastReply(a, { last_assistant_message: 'done' })).toBe('done');
    expect(lastReply('claude', { last_assistant_message: 5 })).toBeUndefined();
    expect(lastReply('claude', null)).toBeUndefined();
  });

  it('agy: takes the last non-empty PLANNER_RESPONSE, skipping tool-only steps and other types', () => {
    const file = path.join(dir, 't.jsonl');
    fs.writeFileSync(file, [
      step({ type: 'PLANNER_RESPONSE', content: 'first' }),
      step({ type: 'PLANNER_RESPONSE', content: 'PONG', thinking: '...' }),
      step({ type: 'RUN_COMMAND', content: 'ls' }),
      step({ type: 'PLANNER_RESPONSE', content: '' }),
      '',
    ].join('\n'));
    expect(lastReply('agy', { transcriptPath: file })).toBe('PONG');
  });

  it('agy: only reads the last 1 MB and tolerates the cut first line', () => {
    const file = path.join(dir, 'big.jsonl');
    const filler = step({ type: 'OTHER', content: 'x'.repeat(1000) });
    fs.writeFileSync(file, [step({ type: 'PLANNER_RESPONSE', content: 'old' }), ...Array(1500).fill(filler)].join('\n') + '\n');
    expect(lastReply('agy', { transcriptPath: file })).toBeUndefined();
  });

  it('agy: missing file or path gives undefined and a warning, not an exception', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(lastReply('agy', { transcriptPath: path.join(dir, 'nope.jsonl') })).toBeUndefined();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
    expect(lastReply('agy', {})).toBeUndefined();
  });

  it('agy: synthetic payload returns pre-verified reply directly without re-scanning tail', () => {
    expect(lastReply('agy', { _synthetic: true, last_assistant_message: 'VERDICT: PASS\nok' })).toBe('VERDICT: PASS\nok');
  });
});

describe('readAgyCompletedTurnReply', () => {
  it('matches current turn with <USER_REQUEST> wrapper and prevents cross-turn bleed on resumed sessions', () => {
    const file = path.join(dir, 'transcript.jsonl');
    const turn1 = [
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n第一轮评审\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '第一轮结论' }),
    ].join('\n') + '\n';
    fs.writeFileSync(file, turn1);
    const turn1Size = fs.statSync(file).size;

    const r1 = readAgyCompletedTurnReply({ transcriptPath: file, minByteOffset: 0, expectedUserText: '第一轮\u0000评审' });
    expect(r1).toMatchObject({ reply: '第一轮结论', userStepIndex: 0, replyStepIndex: 1, fileSize: turn1Size });

    // Resumed session starting at turn1Size: must NOT bleed turn 1 reply before turn 2 finishes.
    expect(readAgyCompletedTurnReply({ transcriptPath: file, minByteOffset: turn1Size, expectedUserText: '第二轮复核' })).toBeNull();

    // Turn 2 user input + tool call only (no final text yet) -> still null.
    fs.appendFileSync(file, [
      JSON.stringify({ step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n第二轮复核\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '正在读文件', tool_calls: [{ name: 'read_file' }] }),
    ].join('\n') + '\n');
    expect(readAgyCompletedTurnReply({ transcriptPath: file, minByteOffset: turn1Size, expectedUserText: '第二轮复核' })).toBeNull();

    // Final DONE PLANNER_RESPONSE without tool_calls -> matches turn 2 cleanly, rejects mismatched prompt.
    fs.appendFileSync(file, JSON.stringify({ step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '第二轮最终结论' }) + '\n');
    expect(readAgyCompletedTurnReply({ transcriptPath: file, minByteOffset: turn1Size, expectedUserText: '完全无关的提示词' })).toBeNull();
    expect(readAgyCompletedTurnReply({ transcriptPath: file, minByteOffset: turn1Size, expectedUserText: '第二轮复核' })).toMatchObject({
      reply: '第二轮最终结论',
      userStepIndex: 2,
      replyStepIndex: 4,
    });
  });

  it('rejects ERROR_MESSAGE, torn trailing JSON lines, or PLANNER_RESPONSE missing explicit DONE', () => {
    const file = path.join(dir, 'err.jsonl');
    fs.writeFileSync(file, [
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'hello' }),
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'ERROR_MESSAGE', status: 'DONE', error: 'quota exceeded' }),
    ].join('\n') + '\n');
    expect(readAgyCompletedTurnReply({ transcriptPath: file, expectedUserText: 'hello' })).toBeNull();
    expect(isAgyTranscriptTerminalError(file, 0)).toBe(true);

    // Torn trailing line (e.g. half-flushed error after a valid reply) must reject.
    const tornFile = path.join(dir, 'torn.jsonl');
    fs.writeFileSync(tornFile, [
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'hello' }),
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'partial' }),
      '{"step_index":2,"type":"ERROR_MESSAGE","error":"trunc',
    ].join('\n'));
    expect(readAgyCompletedTurnReply({ transcriptPath: tornFile, expectedUserText: 'hello' })).toBeNull();

    // Missing explicit DONE status must reject.
    const noDoneFile = path.join(dir, 'nodone.jsonl');
    fs.writeFileSync(noDoneFile, [
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'hello' }),
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'streaming...' }),
    ].join('\n') + '\n');
    expect(readAgyCompletedTurnReply({ transcriptPath: noDoneFile, expectedUserText: 'hello' })).toBeNull();
  });
});

describe('capBody', () => {
  it('keeps short bodies and truncates long ones with a marker', () => {
    expect(capBody('abc')).toBe('abc');
    const out = capBody('a'.repeat(CARD_MAX + 10));
    expect(out.startsWith('a'.repeat(CARD_MAX))).toBe(true);
    expect(out.endsWith('\n…（已截断）')).toBe(true);
  });
});
