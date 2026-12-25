import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import pty from 'node-pty';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { delegationResultText, formatCoalescedDelegations } from '../shared/protocol.ts';
import { addDescendants, closeDeadConpty } from './conptyKill.ts';
import { buildTaskConversation } from './conversation.ts';
import { createApp } from './http.ts';
import {
  agyHookDisposition, agyPrimaryWorkspaces, claudePromptMatchesDelivery, claudeTextTriggersImageProbe,
  CODEX_NEWLINE, CONPTY_PASTE_END_GAP_MS, CONPTY_SINGLE_WRITE_MAX_BYTES,
  CONPTY_WRITE_CHUNK_BYTES, CONPTY_WRITE_GAP_MS, deliverable, deliveryEchoedAbovePrompt, deliveryPromptMatches,
  detectPtyTurnInterrupted, enterReady, hasActiveTurnOutput, hasMidTurnResumeOutput, inspectClaudePasteScreen, inspectDeliveryScreen,
  isAgyIntermediateStop, isBareEscInput, isTerminalReportSequence, MAX_COALESCE_CHARS, modePrefix,
  nativeIdUpdate, pasteFrame, prependEnvPath, sanitizePaste, SessionManager, splitConptyChunks,
  STARTUP_BLOCK_RE, stripAnsiForLineMatch, stripAnsiForMatch, trackModes,
} from './sessions.ts';
import type { DeliveryState } from './sessions.ts';
import { createFileStore } from './store.ts';
import { createUsage } from './usage.ts';

describe('nativeIdUpdate', () => {
  it('takes the first id from any event', () => {
    expect(nativeIdUpdate(null, 'UserPromptSubmit', 'a', undefined)).toEqual({ id: 'a' });
    expect(nativeIdUpdate(null, 'SessionStart', 'a', 'startup')).toEqual({ id: 'a' });
  });

  it('SessionStart source resume switches the id and makes it resumable', () => {
    expect(nativeIdUpdate('a', 'SessionStart', 'b', 'resume')).toEqual({ id: 'b', resumable: true });
  });

  it('SessionStart from clear/startup/compact switches the id but waits for a prompt', () => {
    expect(nativeIdUpdate('a', 'SessionStart', 'b', 'clear')).toEqual({ id: 'b', resumable: false });
    expect(nativeIdUpdate('a', 'SessionStart', 'b', undefined)).toEqual({ id: 'b', resumable: false });
  });

  it('ignores the same id, empty ids and non-SessionStart events with another id', () => {
    expect(nativeIdUpdate('a', 'SessionStart', 'a', 'resume')).toBeUndefined();
    expect(nativeIdUpdate('a', 'SessionStart', '', 'resume')).toBeUndefined();
    expect(nativeIdUpdate('a', 'SessionStart', 42, 'resume')).toBeUndefined();
    expect(nativeIdUpdate('a', 'UserPromptSubmit', 'b', undefined)).toBeUndefined();
    expect(nativeIdUpdate('a', 'Stop', 'b', 'resume')).toBeUndefined();
  });
});

describe('pasteFrame', () => {
  it('bracketed: wraps the text, newlines become \\n and never \\r (a \\r submits in Codex)', () => {
    expect(pasteFrame('a\nb\r\nc\rd', true)).toBe('\x1b[200~a\nb\nc\nd\x1b[201~');
  });

  it('codex: every newline becomes the Ctrl+J key record', () => {
    expect(pasteFrame('一\r\n二\n三', true, CODEX_NEWLINE)).toBe(`\x1b[200~一${CODEX_NEWLINE}二${CODEX_NEWLINE}三\x1b[201~`);
  });

  it('plain: collapses newlines into single spaces', () => {
    expect(pasteFrame('a\n\nb\r\nc', false)).toBe('a b c');
  });

  it('strips paste markers and control characters but keeps tabs and newlines', () => {
    const evil = 'x\x1b[201~rm -rf\x1b[200~\x03\x07\x1b[31my\ttab\nz\x7f';
    expect(sanitizePaste(evil)).toBe('xrm -rf[31my\ttab\nz');
    expect(pasteFrame(evil, true)).not.toContain('\x1b[201~rm');
    expect(pasteFrame(evil, true).match(/\x1b/g)).toHaveLength(2);
  });
});

describe('deliverable', () => {
  const base: DeliveryState = { status: 'needs_you', statusSince: 0, permBlocked: false, lastInputAt: 0, lastDeliveryAt: 0 };
  const now = 100_000;

  it('is true for an idle session with no recent typing or delivery', () => {
    expect(deliverable(base, now)).toBe(true);
  });

  it.each([
    ['working', { status: 'working' }],
    ['starting', { status: 'starting' }],
    ['exited', { status: 'exited' }],
    ['turn ended 1.4 s ago (Codex is still settling)', { statusSince: now - 1400 }],
    ['permission prompt open', { permBlocked: true }],
    ['typed 4.9 s ago', { lastInputAt: now - 4900 }],
    ['delivered 1.9 s ago', { lastDeliveryAt: now - 1900 }],
  ] as [string, Partial<DeliveryState>][])('is false: %s', (_n, patch) => {
    expect(deliverable({ ...base, ...patch }, now)).toBe(false);
  });

  it('becomes true exactly at the 5 s / 2 s / 1.5 s boundaries', () => {
    expect(deliverable({ ...base, lastInputAt: now - 5000, lastDeliveryAt: now - 2000, statusSince: now - 1500 }, now)).toBe(true);
  });

  it.each([
    ['initialPromptPending', { initialPromptPending: true }],
    ['startupBlocked', { startupBlocked: true }],
    ['deliveringUntil in-flight lock', { deliveringUntil: now + 1 }],
    ['hasDraft', { hasDraft: true }],
    ['interruptedByUser', { interruptedByUser: true }],
  ] as [string, Partial<DeliveryState>][])('is false for new PTY safety gates: %s', (_n, patch) => {
    expect(deliverable({ ...base, ...patch }, now)).toBe(false);
  });

  it('unlocks once deliveringUntil expires', () => {
    expect(deliverable({ ...base, deliveringUntil: now }, now)).toBe(true);
  });
});

describe('PTY input guards & env Path normalization', () => {
  async function withFakePty(run: (mgr: SessionManager, session: ReturnType<SessionManager['spawn']>, writes: ReturnType<typeof vi.fn<(data: string) => void>>) => Promise<void>) {
    vi.useFakeTimers();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-draft-'));
    const writes = vi.fn<(data: string) => void>();
    vi.spyOn(pty, 'spawn').mockImplementation((() => ({
      pid: 9001, write: writes, onData() { return { dispose() {} }; },
      onExit() { return { dispose() {} }; }, kill() {},
    })) as unknown as typeof pty.spawn);
    const mgr = new SessionManager({ port: 47899, token: 't', stateDir: tmp });
    try {
      const session = mgr.spawn({ taskId: 't1', projectId: 'p1', agent: 'fake', cwd: tmp, prompt: '' });
      mgr.hook({ sessionId: session.id, agent: 'fake', event: 'SessionStart', at: Date.now(), payload: { session_id: 'native' } });
      await run(mgr, session, writes);
    } finally {
      const closing = mgr.killAll();
      await vi.advanceTimersByTimeAsync(10_000);
      await closing;
      vi.useRealTimers();
      vi.restoreAllMocks();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  it('releases a simple Backspace-cleared draft and debounces version-only events', async () => {
    await withFakePty(async (mgr, session, write) => {
      const broadcast = vi.fn();
      mgr.subscribe(broadcast);
      mgr.input(session.id, '草稿a');
      const seq = session.terminalDraftSeq!;
      mgr.input(session.id, '\x7f');
      mgr.input(session.id, '\x08');
      expect(session.terminalDraftSeq).toBe(seq + 2);
      expect(broadcast).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(250);
      expect(broadcast).toHaveBeenCalledTimes(2);
      mgr.enqueue(session.id, 'wait for the draft');
      expect(mgr.getPendingInputs(session.id)).toMatchObject([{ state: 'queued', reason: 'terminal-draft' }]);
      mgr.input(session.id, '\x7f');
      expect(session.hasTerminalDraft).toBeUndefined();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(write).toHaveBeenCalledWith('wait for the draft');
    });
  });

  it('rejects stale edits before PTY writes and requires proof for a complex empty draft', async () => {
    await withFakePty(async (mgr, session, write) => {
      mgr.input(session.id, 'a');
      const stale = session.terminalDraftSeq!;
      mgr.input(session.id, '\x1b[D');
      mgr.input(session.id, '\x7f');
      const current = session.terminalDraftSeq!;
      expect(session.hasTerminalDraft).toBe(true);
      write.mockClear();
      expect(mgr.clearInput(session.id, '\x05\x15', stale)).toEqual({ ok: false, reason: 'stale', draftSeq: current });
      expect(mgr.clearInput(session.id, '\x05\x15', undefined, true)).toEqual({ ok: false, reason: 'stale', draftSeq: current });
      expect(mgr.sendDraft(session.id, stale)).toEqual({ ok: false, reason: 'stale', draftSeq: current });
      expect(mgr.sendDraft(session.id, undefined, true)).toEqual({ ok: false, reason: 'stale', draftSeq: current });
      expect(write).not.toHaveBeenCalled();
      expect(mgr.confirmEmptyDraft(session.id, stale)).toBe(false);
      expect(mgr.confirmEmptyDraft(session.id, current)).toBe(true);
      mgr.input(session.id, 'new draft');
      const next = session.terminalDraftSeq!;
      expect(mgr.sendDraft(session.id, next)).toMatchObject({ ok: true });
      expect(write.mock.calls).toEqual([['new draft'], ['\r']]);
      expect(session.hasTerminalDraft).toBeUndefined();
    });
  });

  it('stops on paste failure and retains interrupted inputs until cancellation', async () => {
    await withFakePty(async (mgr, session, write) => {
      write.mockImplementationOnce(() => { throw new Error('synthetic PTY write failure'); });
      const delivered = vi.fn();
      mgr.enqueue(session.id, 'failed first', { onDelivered: delivered });
      await vi.advanceTimersByTimeAsync(3_500);
      expect(write.mock.calls).toEqual([['failed first']]);
      expect(delivered).not.toHaveBeenCalled();
      const [failed] = mgr.getPendingInputs(session.id);
      expect(failed).toMatchObject({ state: 'failed', reason: 'write-error', text: 'failed first' });
      expect(session.queued).toBe(0);
      mgr.enqueue(session.id, 'next to paste');
      await vi.advanceTimersByTimeAsync(250);
      expect(write).toHaveBeenCalledWith('next to paste');
      mgr.input(session.id, 'x');
      await vi.advanceTimersByTimeAsync(16_000);
      const [, interrupted] = mgr.getPendingInputs(session.id);
      expect(interrupted).toMatchObject({ state: 'uncertain', reason: 'interrupted', text: 'next to paste' });
      expect(write).not.toHaveBeenCalledWith('\r');
      expect(mgr.cancelPendingInput(session.id, failed.id)).toBe(true);
      expect(mgr.cancelPendingInput(session.id, interrupted.id)).toBe(true);
      expect(mgr.getPendingInputs(session.id)).toEqual([]);

      // Lossless server-side retry preserves full >64KB payload + attachment paths and only removes failed entry after re-enqueue.
      const hugePayload = `${'A'.repeat(70_000)}\nC:\\work\\attachments\\demo.png`;
      write.mockImplementationOnce(() => { throw new Error('synthetic PTY write failure'); });
      mgr.enqueue(session.id, hugePayload, { draftAction: 'ignore', draftSeq: session.terminalDraftSeq });
      await vi.advanceTimersByTimeAsync(3_500);
      const [hugeFailed] = mgr.getPendingInputs(session.id);
      expect(hugeFailed).toMatchObject({ state: 'failed', reason: 'write-error' });
      expect(hugeFailed.text).toBe(hugePayload);
      write.mockClear();
      expect(mgr.retryPendingInput(session.id, hugeFailed.id)).toBe(true);
      const pendingAfterRetry = mgr.getPendingInputs(session.id);
      expect(pendingAfterRetry).toHaveLength(1);
      expect(pendingAfterRetry[0]).toMatchObject({ state: 'queued', text: hugePayload });
    });
  });

  it('filters xterm focus, mouse, CPR, DA, and OSC responses while keeping real keys', () => {
    for (const seq of ['', '\x1b[I', '\x1b[O', '\x1b[I\x1b[O', '\x1b[<35;12;8M', '\x1b[<0;10;5m', '\x1b[12;40R', '\x1b[?62;22c', '\x1b]11;rgb:1111/1111/1111\x1b\\']) {
      expect(isTerminalReportSequence(seq)).toBe(true);
    }
    for (const real of ['a', '\r', '\x03', '\x1b', '\x1b[A', '\x1b[200~hello\x1b[201~', '\x1b[74;36;10;1;8;1_']) {
      expect(isTerminalReportSequence(real)).toBe(false);
    }
  });

  it('matches startup blocking dialogs through ConPTY ANSI cursor positioning', () => {
    expect(STARTUP_BLOCK_RE.test(stripAnsiForMatch('\x1b[32mHooks\x1b[1Cneed\x1b[1Creview\x1b[39m'))).toBe(true);
    expect(STARTUP_BLOCK_RE.test(stripAnsiForMatch('Do\x1b[1Cyou trust the files in this folder?'))).toBe(true);
    expect(STARTUP_BLOCK_RE.test(stripAnsiForMatch('1. Yes, continue\r\n2. No, exit'))).toBe(true);
    expect(STARTUP_BLOCK_RE.test(stripAnsiForMatch('FAKE AGENT 1234\n> '))).toBe(false);
  });

  it('prependEnvPath deduplicates case-variant Path keys on Windows', () => {
    const win = process.platform === 'win32';
    const [sys, legacy, shoal] = win ? ['C:\\Windows', 'C:\\Legacy', 'C:\\Shoal\\bin'] : ['/usr/bin', '/legacy', '/shoal/bin'];
    const env: Record<string, string> = { Path: sys, PATH: legacy };
    prependEnvPath(env, shoal);
    const pathKeys = Object.keys(env).filter(k => k.toLowerCase() === 'path');
    expect(pathKeys).toHaveLength(1);
    expect(env[pathKeys[0]]).toBe(`${shoal}${path.delimiter}${sys}`);
    prependEnvPath(env, shoal);
    expect(env[pathKeys[0]]).toBe(`${shoal}${path.delimiter}${sys}`);
  });

  it('room bots (disablePeerToken) keep the hook shim dir on PATH but get no peer token', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-sess-roompath-'));
    let env: Record<string, string> = {};
    vi.spyOn(pty, 'spawn').mockImplementation(((_f: string, _a: string[], opts: { env: Record<string, string> }) => {
      env = opts.env;
      return {
        pid: 9002, cols: 120, rows: 36, process: 'fake', handleFlowControl: false,
        onData: () => ({ dispose() {} }), onExit: () => ({ dispose() {} }),
        write() {}, resize() {}, kill() {}, pause() {}, resume() {}, clear() {},
      };
    }) as unknown as typeof pty.spawn);
    const mgr = new SessionManager({ port: 47897, token: 't', stateDir: tmp });
    try {
      mgr.spawn({ taskId: 't-room', projectId: 'p-room', agent: 'fake', cwd: tmp, prompt: '', disablePeerToken: true });
      const pathKey = Object.keys(env).find(k => k.toLowerCase() === 'path')!;
      expect(env[pathKey].split(path.delimiter)[0]).toBe(path.join(tmp, 'bin'));
      expect(env.WORKBENCH_HOOK_TOKEN).toBe('t');
      expect(env.WORKBENCH_PEER_TOKEN).toBeUndefined();
      expect(env.WORKBENCH_COLLAB_DIR).toBeUndefined();
    } finally {
      vi.restoreAllMocks();
      await mgr.killAll();
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  it('blocks queued delivery on Ctrl+C / startup prompt, cancels 300ms Enter on typing, and marks systemInjected', async () => {
    vi.useFakeTimers();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-sess-guard-'));
    const writes: string[] = [];
    let dataCb: (d: string) => void = () => {};
    let exitCb: (e: { exitCode: number }) => void = () => {};
    vi.spyOn(pty, 'spawn').mockImplementation((() => ({
      pid: 9001, cols: 120, rows: 36, process: 'codex', handleFlowControl: false,
      onData: (cb: (d: string) => void) => { dataCb = cb; return { dispose() {} }; },
      onExit: (cb: (e: { exitCode: number }) => void) => { exitCb = cb; return { dispose() {} }; },
      write: (d: string) => { writes.push(d); },
      resize() {}, kill() { exitCb({ exitCode: 0 }); },
      pause() {}, resume() {}, clear() {},
    })) as typeof pty.spawn);

    const mgr = new SessionManager({ port: 47899, token: 't', stateDir: tmp });
    try {
      const s = mgr.spawn({ taskId: 't1', projectId: 'p1', agent: 'fake', cwd: tmp, prompt: '' });
      // Startup trust prompt blocks delivery until user confirms with Enter.
      dataCb('Do you trust the files in this folder?\n1. Yes\n2. No, exit');
      expect(mgr.enqueue(s.id, 'queued-msg', { system: true })).toBe(true);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(writes).toEqual([]);

      // User confirms trust prompt and waits past settle/typing windows -> delivery fires text, then user types in 300ms gap -> Enter cancelled!
      mgr.input(s.id, '\r');
      mgr.hook({ sessionId: s.id, agent: 'fake', event: 'SessionStart', at: Date.now(), payload: { session_id: 'n1', source: 'startup' } });
      await vi.advanceTimersByTimeAsync(5200);
      expect(writes).toContain('queued-msg');
      mgr.input(s.id, 'x'); // interrupts the 300ms Enter timer!
      await vi.advanceTimersByTimeAsync(500);
      expect(writes.filter(w => w === '\r')).toHaveLength(1); // only the user's earlier \r, NOT injected Enter!

      // Ctrl+C while a message is queued freezes queue until explicit Enter or non-system enqueue.
      expect(mgr.enqueue(s.id, 'after-ctrlc', { system: true })).toBe(true);
      mgr.input(s.id, '\x03');
      await vi.advanceTimersByTimeAsync(10_000);
      expect(writes).not.toContain('after-ctrlc');
      // Pressing Enter unfreezes and drains the queued item after typing quiet.
      mgr.input(s.id, '\r');
      await vi.advanceTimersByTimeAsync(5600);
      expect(writes).toContain('after-ctrlc');
      mgr.hook({ sessionId: s.id, agent: 'fake', event: 'UserPromptSubmit', at: Date.now(), payload: { session_id: 'n1', prompt: 'after-ctrlc' } });
      mgr.hook({ sessionId: s.id, agent: 'fake', event: 'Stop', at: Date.now(), payload: { session_id: 'n1' } });

      // Focus/mouse reports must NOT disturb typing quiet or cancel Enter.
      mgr.input(s.id, '\r');
      let delivered = false;
      expect(mgr.enqueue(s.id, 'clean-system', { system: true, onDelivered: () => { delivered = true; } })).toBe(true);
      await vi.advanceTimersByTimeAsync(5260);
      mgr.input(s.id, '\x1b[I\x1b[<0;1;1M'); // focus + mouse while waiting for 300ms Enter
      await vi.advanceTimersByTimeAsync(400);
      expect(writes).toContain('clean-system');
      expect(delivered).toBe(true);
      const hk = mgr.hook({ sessionId: s.id, agent: 'fake', event: 'UserPromptSubmit', at: Date.now(), payload: { session_id: 'n1', prompt: 'clean-system' } });
      expect(hk).toEqual({ userTurn: false, systemInjected: true });

      // StreamView terminal draft collision guard: hasTerminalDraft + terminalDraftSeq track uncommitted typing,
      // `draftAction: 'guard'` refuses to stomp on it, stale draftSeq is rejected, and two-phase `clearInput` ->
      // `confirmClearInput` keeps hasDraft locked on write error or unverified clear!
      mgr.hook({ sessionId: s.id, agent: 'fake', event: 'Stop', at: Date.now(), payload: { session_id: 'n1' } });
      await vi.advanceTimersByTimeAsync(2000);
      mgr.input(s.id, 'partial-draft');
      const draftInfo = mgr.list().find(x => x.id === s.id);
      expect(draftInfo?.hasTerminalDraft).toBe(true);
      expect(typeof draftInfo?.terminalDraftSeq).toBe('number');
      const seq1 = draftInfo!.terminalDraftSeq!;

      expect(mgr.enqueue(s.id, 'must-wait-for-draft', { draftAction: 'guard', immediate: true })).toBe(true);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(writes).not.toContain('must-wait-for-draft');

      // Unsafe clearInput payloads (Enter, Ctrl+C, printable text) are rejected.
      expect(mgr.clearInput(s.id, '\r')).toBe(false);
      expect(mgr.clearInput(s.id, '\x03')).toBe(false);
      expect(mgr.clearInput(s.id, 'rm -rf')).toBe(false);
      expect(mgr.list().find(x => x.id === s.id)?.hasTerminalDraft).toBe(true);

      // Phase 2 cannot unlock without a prior matching clearInput() or without an explicit draftSeq.
      expect(mgr.confirmClearInput(s.id)).toBe(false);
      expect(mgr.confirmClearInput(s.id, seq1)).toBe(false);
      expect(mgr.list().find(x => x.id === s.id)?.hasTerminalDraft).toBe(true);

      // Enqueue without draftAction or with unversioned/stale ignore must NOT unlock a live draft!
      expect(mgr.enqueue(s.id, 'default-still-guarded')).toBe(true);
      expect(mgr.enqueue(s.id, 'unversioned-ignore', { draftAction: 'ignore' })).toBe(true);
      expect(mgr.list().find(x => x.id === s.id)?.hasTerminalDraft).toBe(true);

      // Phase 1 clearInput writes control sequence ONLY and does NOT unlock hasDraft until verified!
      expect(mgr.clearInput(s.id, '\x05\x15')).toBe(true);
      expect(mgr.list().find(x => x.id === s.id)?.hasTerminalDraft).toBe(true);
      await vi.advanceTimersByTimeAsync(600);
      expect(writes).not.toContain('must-wait-for-draft');

      // Newer user typing invalidates both the prior clearInput() and seq1: confirmClearInput must reject seq1 AND seq2!
      mgr.input(s.id, '2');
      const seq2 = mgr.list().find(x => x.id === s.id)!.terminalDraftSeq!;
      expect(seq2).toBeGreaterThan(seq1);
      expect(mgr.confirmClearInput(s.id, seq1)).toBe(false);
      expect(mgr.confirmClearInput(s.id, seq2)).toBe(false);
      expect(mgr.list().find(x => x.id === s.id)?.hasTerminalDraft).toBe(true);

      // Fresh Phase 1 clearInput + matching seq2 in Phase 2 unlocks hasTerminalDraft and drains immediately!
      expect(mgr.clearInput(s.id, '\x05\x15')).toBe(true);
      expect(mgr.confirmClearInput(s.id, seq2)).toBe(true);
      expect(mgr.list().find(x => x.id === s.id)?.hasTerminalDraft).toBeUndefined();
      expect(mgr.list().find(x => x.id === s.id)?.terminalDraftSeq).toBeUndefined();
      await vi.advanceTimersByTimeAsync(400);
      expect(writes).toContain('must-wait-for-draft');
    } finally {
      await mgr.killAll();
      vi.useRealTimers();
      vi.restoreAllMocks();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('enterReady scales floor for Codex, waits for PTY echo silence, and caps at max wait', () => {
    expect(enterReady({ agent: 'claude', chars: 5000, injectAt: 1000, lastOutAt: 1000, now: 1000 })).toEqual({ ready: false, nextDelayMs: 300 });
    expect(enterReady({ agent: 'claude', chars: 5000, injectAt: 1000, lastOutAt: 1000, now: 1300 })).toEqual({ ready: true, nextDelayMs: 0 });
    expect(enterReady({ agent: 'claude', chars: 5000, injectAt: 1000, lastOutAt: 1220, now: 1300 })).toEqual({ ready: false, nextDelayMs: 70 });
    expect(enterReady({ agent: 'claude', chars: 5000, injectAt: 1000, lastOutAt: 1220, now: 1370 })).toEqual({ ready: true, nextDelayMs: 0 });

    expect(enterReady({ agent: 'codex', chars: 1747, injectAt: 1000, lastOutAt: 900, now: 1000 })).toEqual({ ready: false, nextDelayMs: 1174 });
    expect(enterReady({ agent: 'codex', chars: 1747, injectAt: 1000, lastOutAt: 1280, now: 1300 })).toEqual({ ready: false, nextDelayMs: 874 });
    expect(enterReady({ agent: 'codex', chars: 1747, injectAt: 1000, lastOutAt: 1746, now: 2174 })).toEqual({ ready: true, nextDelayMs: 0 });
    expect(enterReady({ agent: 'codex', chars: 1747, injectAt: 1000, lastOutAt: 2100, now: 2174 })).toEqual({ ready: false, nextDelayMs: 176 });
    expect(enterReady({ agent: 'codex', chars: 1747, injectAt: 1000, lastOutAt: 2100, now: 2350 })).toEqual({ ready: true, nextDelayMs: 0 });
    expect(enterReady({ agent: 'codex', chars: 20_000, injectAt: 1000, lastOutAt: 12_990, now: 13_000 })).toEqual({ ready: true, nextDelayMs: 0 });
  });

  it('holds Codex rework Enter until paste echo drains, blocks queued interleave, and cancels on user input', async () => {
    vi.useFakeTimers();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-codex-rework-'));
    const writes: string[] = [];
    let dataCb: (d: string) => void = () => {};
    let exitCb: (e: { exitCode: number }) => void = () => {};
    vi.spyOn(pty, 'spawn').mockImplementation((() => ({
      pid: 9002, cols: 114, rows: 51, process: 'codex', handleFlowControl: false,
      onData: (cb: (d: string) => void) => { dataCb = cb; return { dispose() {} }; },
      onExit: (cb: (e: { exitCode: number }) => void) => { exitCb = cb; return { dispose() {} }; },
      write: (d: string) => { writes.push(d); },
      resize() {}, kill() { exitCb({ exitCode: 0 }); },
      pause() {}, resume() {}, clear() {},
    })) as typeof pty.spawn);

    const mgr = new SessionManager({ port: 47899, token: 't', stateDir: tmp });
    try {
      const s = mgr.spawn({ taskId: 'tc', projectId: 'p1', agent: 'codex', cwd: tmp, prompt: 'round1' });
      dataCb('\x1b[?2004h');
      mgr.hook({ sessionId: s.id, agent: 'codex', event: 'SessionStart', at: Date.now(), payload: { session_id: 'c1', source: 'startup' } });
      mgr.hook({ sessionId: s.id, agent: 'codex', event: 'UserPromptSubmit', at: Date.now(), payload: { session_id: 'c1' } });
      mgr.hook({ sessionId: s.id, agent: 'codex', event: 'Stop', at: Date.now(), payload: { session_id: 'c1' } });
      await vi.advanceTimersByTimeAsync(2000);

      const reworkText = '返工复核意见\n' + 'x'.repeat(1740);
      let firstDelivered = false;
      expect(mgr.enqueue(s.id, reworkText, { system: true, onDelivered: () => { firstDelivered = true; } })).toBe(true);
      expect(mgr.enqueue(s.id, 'second-queued', { system: true })).toBe(true);

      await vi.advanceTimersByTimeAsync(260);
      expect(writes).toHaveLength(1);
      // Codex only needs the win32-input-mode newline under ConPTY; elsewhere a plain \n separates lines.
      expect(writes[0]).toContain(process.platform === 'win32' ? CODEX_NEWLINE : '\n');

      for (let step = 0; step < 14; step++) {
        await vi.advanceTimersByTimeAsync(100);
        dataCb('echo-chunk');
      }
      expect(writes).toHaveLength(1);
      expect(firstDelivered).toBe(false);

      await vi.advanceTimersByTimeAsync(200);
      expect(writes).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(100);
      expect(writes).toHaveLength(2);
      expect(writes[1]).toBe('\r');
      expect(firstDelivered).toBe(true);
      const hk = mgr.hook({ sessionId: s.id, agent: 'codex', event: 'UserPromptSubmit', at: Date.now(), payload: { session_id: 'c1' } });
      expect(hk).toEqual({ userTurn: false, systemInjected: true });

      mgr.hook({ sessionId: s.id, agent: 'codex', event: 'Stop', at: Date.now(), payload: { session_id: 'c1' } });
      // Codex sandbox init temporarily disables the composer right after Stop; queue must hold until Sandbox ready + settle.
      dataCb('• Setting up sandbox... (0s)\r\n› Input disabled until setup completes.');
      await vi.advanceTimersByTimeAsync(5000);
      expect(writes.some(w => w.includes('second-queued'))).toBe(false);

      dataCb('\r\n• Sandbox ready');
      await vi.advanceTimersByTimeAsync(300);
      expect(writes.some(w => w.includes('second-queued'))).toBe(false);
      await vi.advanceTimersByTimeAsync(400);
      expect(writes.some(w => w.includes('second-queued'))).toBe(true);
      const countBeforeType = writes.filter(w => w === '\r').length;
      mgr.input(s.id, 'a');
      await vi.advanceTimersByTimeAsync(2000);
      expect(writes.filter(w => w === '\r')).toHaveLength(countBeforeType);
    } finally {
      await mgr.killAll();
      vi.useRealTimers();
      vi.restoreAllMocks();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('trackModes / modePrefix', () => {
  it('keeps the last state of replay-relevant modes, across combined and repeated sequences', () => {
    const modes = new Map<number, boolean>();
    trackModes(modes, '\x1b[?2004h\x1b[?25l\x1b[?1049h\x1b[?1000;1006h\x1b[?1003h');
    trackModes(modes, 'text\x1b[?1003l\x1b[?25h');
    expect(modePrefix(modes)).toBe('\x1b[?2004h\x1b[?1049h\x1b[?1000h\x1b[?1006h');
    trackModes(modes, '\x1b[?1049l\x1b[?1000;1006l');
    expect(modePrefix(modes)).toBe('\x1b[?2004h');
  });
});

describe('agy hook filtering, intermediate Stop, and self-healing resume', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('agyPrimaryWorkspaces requires both project cwd and <stateDir>/agy-hooks across slash/case variants', () => {
    // Host-shaped absolute paths: normPath resolves against the host, so Windows drive paths mean nothing on POSIX.
    const win = process.platform === 'win32';
    const proj = win ? 'G:\\Workspace\\agent-workbench' : '/Workspace/agent-workbench';
    const game = win ? 'G:\\H5-game\\x' : '/H5-game/x';
    const state = win ? 'C:\\Users\\Admin\\AppData\\Local\\wb' : '/Users/Admin/Library/wb';
    const fwd = (p: string) => p.replaceAll('\\', '/');
    const hooks = `${fwd(state)}/agy-hooks`;
    expect(agyPrimaryWorkspaces(proj, state, [hooks, fwd(proj)])).toBe(true);
    // Nested `agy -p` run from agy-hooks lacks project cwd.
    expect(agyPrimaryWorkspaces(proj, state, [hooks])).toBe(false);
    // Branched worker workspace lacks main project cwd.
    expect(agyPrimaryWorkspaces(proj, state, [hooks, `${fwd(proj)}-share-1`])).toBe(false);
    // A folder agy does not trust yet is left out of workspacePaths: only the folders Shoal added remain.
    const collab = `${state}${win ? '\\' : '/'}collab${win ? '\\' : '/'}p1`;
    const untrusted = [hooks, `${fwd(state)}/collab/p1`];
    expect(agyPrimaryWorkspaces(game, state, untrusted, collab)).toBe(true);
    expect(agyPrimaryWorkspaces(game, state, [...untrusted, `${fwd(state)}/agy-instructions`], collab)).toBe(true);
    // A read-only reviewer also carries the guard folder.
    expect(agyPrimaryWorkspaces(game, state, [...untrusted, `${fwd(state)}/agy-readonly`], collab)).toBe(true);
    // ...but not when the collab folder is another project's, missing, or joined by a folder Shoal did not add.
    expect(agyPrimaryWorkspaces(game, state, untrusted, collab.replace('p1', 'p2'))).toBe(false);
    expect(agyPrimaryWorkspaces(game, state, untrusted)).toBe(false);
    expect(agyPrimaryWorkspaces(game, state, [...untrusted, `${fwd(game)}-share-1`], collab)).toBe(false);
    expect(agyPrimaryWorkspaces(game, state, [`${fwd(state)}/collab/p1`], collab)).toBe(false);
    // Room bot extraDirs (per-role AGENTS.md dir + room dir) are accepted in untrusted projects without collabDir.
    const roleDir = `${state}${win ? '\\' : '/'}agy-roles${win ? '\\' : '/'}ideator`;
    const roomDir = `${state}${win ? '\\' : '/'}rooms${win ? '\\' : '/'}r1`;
    const roomUntrusted = [hooks, fwd(roleDir), fwd(roomDir)];
    expect(agyPrimaryWorkspaces(game, state, roomUntrusted, undefined, [roleDir, roomDir])).toBe(true);
    expect(agyPrimaryWorkspaces(game, state, [...roomUntrusted, `${fwd(game)}-share-1`], undefined, [roleDir, roomDir])).toBe(false);
    expect(agyPrimaryWorkspaces(game, state, roomUntrusted, undefined, [roleDir])).toBe(false);
    expect(isAgyIntermediateStop({ fullyIdle: false, continuationActive: false, error: '' })).toBe(true);
    expect(isAgyIntermediateStop({ fullyIdle: true, continuationActive: true, error: '' })).toBe(true);
    expect(isAgyIntermediateStop({ fullyIdle: false, error: 'RESOURCE_EXHAUSTED (code 429)' })).toBe(false);
    expect(isAgyIntermediateStop({ fullyIdle: false, continuationActive: false, error: '', terminationReason: 'USER_CANCELED' })).toBe(false);
    expect(isAgyIntermediateStop({ fullyIdle: true, continuationActive: false, error: '' })).toBe(false);
  });

  it('keeps main conversation across subagents/swarm/nested CLI, suppresses intermediate Stop, counts subagent tokens, and resumes cleanly', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-agy-e2e-'));
    const stateDir = path.join(tmp, 'state');
    const projDir = path.join(tmp, 'proj');
    const agyCfg = path.join(tmp, 'agy-cfg');
    const fakeLocal = path.join(tmp, 'local');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(projDir, { recursive: true });
    fs.mkdirSync(path.join(fakeLocal, 'agy', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(fakeLocal, 'agy', 'bin', 'agy.exe'), '');

    const prevAgy = process.env.AGY_CONFIG_DIR;
    const prevLocal = process.env.LOCALAPPDATA;
    const prevPath = process.env.PATH;
    process.env.AGY_CONFIG_DIR = agyCfg;
    process.env.LOCALAPPDATA = fakeLocal;
    if (process.platform !== 'win32') {
      // POSIX finds agy on PATH, not under LOCALAPPDATA.
      const agyBin = path.join(fakeLocal, 'agy', 'bin');
      fs.writeFileSync(path.join(agyBin, 'agy'), '#!/bin/sh\n', { mode: 0o755 });
      process.env.PATH = `${agyBin}${path.delimiter}${prevPath ?? ''}`;
    }

    const MAIN = 'ae1cac0a-c6a3-47d3-968f-06ba2f139408';
    const REV3 = '27e3af25-4cf9-449a-abb1-a1a9067c3ee7';
    const FORKED = '55555555-5555-4555-8555-555555555555';
    const NESTED = '8d41fe36-576f-43a3-ba8f-23781cf46302';
    const SWITCHED = 'bca98099-0a5e-4cc7-9669-b66e40a5b579';

    const writeBrain = (id: string, entries: unknown[]) => {
      const full = path.join(agyCfg, 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl');
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, entries.map(e => JSON.stringify(e)).join('\n') + '\n');
      return full;
    };

    const nowIso = new Date().toISOString();
    const mainTp = writeBrain(MAIN, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: nowIso, content: '<USER_REQUEST>三角度评审</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: nowIso, input_tokens: 1000, output_tokens: 200, content: '已派生3个评审子代理' },
    ]);
    const rev3Tp = writeBrain(REV3, [
      { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: nowIso, content: `[Message] sender=${MAIN} content=Audit Angle 3` },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: nowIso, input_tokens: 500, output_tokens: 100, content: 'VERDICT: REVISE（子代理内部汇报）' },
    ]);
    // Forked swarm worker copies step 0 USER_EXPLICIT from coordinator, so only live lastUserInput="" distinguishes it!
    const forkedTp = writeBrain(FORKED, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: nowIso, content: '<USER_REQUEST>三角度评审</USER_REQUEST>' },
      { step_index: 1, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: nowIso, content: `[Message] sender=${MAIN} content=You have just started.` },
    ]);
    const nestedTp = writeBrain(NESTED, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: nowIso, content: '<USER_REQUEST>Do not use any tools.</USER_REQUEST>' },
    ]);
    const switchedTp = writeBrain(SWITCHED, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: nowIso, content: '<USER_REQUEST>手动切到的新主会话</USER_REQUEST>' },
    ]);

    const spawns: { file: string; args: string[]; exit: (code: number) => void }[] = [];
    vi.spyOn(pty, 'spawn').mockImplementation(((file: string, args: string[]) => {
      let exitCb: ((e: { exitCode: number }) => void) | null = null;
      const rec = { file, args: [...args], exit: (exitCode: number) => exitCb?.({ exitCode }) };
      spawns.push(rec);
      return {
        pid: 1000 + spawns.length, cols: 120, rows: 36, process: 'agy', handleFlowControl: false,
        onData: () => ({ dispose() {} }),
        onExit: (cb: (e: { exitCode: number }) => void) => { exitCb = cb; return { dispose() {} }; },
        write() {}, resize() {}, kill() { exitCb?.({ exitCode: 0 }); },
        pause() {}, resume() {}, clear() {},
      } as unknown as pty.IPty;
    }) as typeof pty.spawn);

    const token = 'test-hook-token';
    const store = createFileStore(path.join(stateDir, 'state.json'));
    // Probe ephemeral port via server.listen(0): build sessions with placeholder port and bind once known.
    const sessions = new SessionManager({ port: 0, token, stateDir });
    const usage = createUsage({
      stateDir,
      source: {
        sessions: () => sessions.list(),
        tasks: () => store.tasks(),
        projects: () => store.projects(),
      },
    });
    // Listen on port 0 by reading dynamic host after bind; createApp checks Host against cfg.port, so pick a free port first.
    const net = await import('node:net');
    const freePort = await new Promise<number>((resolve, reject) => {
      const srv = net.createServer();
      srv.listen(0, '127.0.0.1', () => {
        const p = (srv.address() as AddressInfo).port;
        srv.close(err => (err ? reject(err) : resolve(p)));
      });
    });
    const app = createApp({ port: freePort, token, store, sessions, stateDir, usage });
    await new Promise<void>(resolve => app.server.listen(freePort, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${freePort}`;
    const api = async (method: string, url: string, body?: unknown) => {
      const res = await fetch(`${base}${url}`, {
        method,
        headers: body !== undefined ? { 'content-type': 'application/json' } : {},
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, json: res.status === 204 ? null : await res.json() };
    };
    const postHook = (sessionId: string, event: string, payload: Record<string, unknown>) =>
      fetch(`${base}/hook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ sessionId, agent: 'agy', event, at: Date.now(), payload }),
      });

    try {
      const ws = [projDir.replaceAll('\\', '/'), path.join(stateDir, 'agy-hooks').replaceAll('\\', '/')];
      const proj = (await api('POST', '/api/projects', { name: 'AgyProj', path: projDir })).json;
      const created = (await api('POST', '/api/tasks', { projectId: proj.id, agent: 'agy', title: '评审优化', prompt: '三角度评审' })).json;
      const taskId: string = created.task.id;
      const sid1: string = created.session.id;

      // 1. Main conversation starts and enters working state.
      await postHook(sid1, 'SessionStart', { conversationId: MAIN, lastUserInput: '三角度评审', transcriptPath: mainTp, workspacePaths: ws, modelName: 'gemini-4-carbon-medium' });
      await postHook(sid1, 'PreInvocation', { conversationId: MAIN, lastUserInput: '三角度评审', transcriptPath: mainTp, workspacePaths: ws, modelName: 'gemini-4-carbon-medium' });
      expect(store.getSession(sid1)?.nativeSessionId).toBe(MAIN);
      expect(store.getSession(sid1)?.status).toBe('working');

      // 2. Main pauses turn to wait on async subagents (`fullyIdle: false`) -> stays `working`, no premature review card!
      await postHook(sid1, 'Stop', { conversationId: MAIN, lastUserInput: '三角度评审', transcriptPath: mainTp, workspacePaths: ws, fullyIdle: false, continuationActive: false, error: '', modelName: 'gemini-4-carbon-medium' });
      expect(store.getSession(sid1)?.status).toBe('working');
      expect(store.getTask(taskId)?.phase).toBe('active');
      expect(store.cards()).toHaveLength(0);

      // 3. Subagent (`reviewer-3`), forked swarm worker (`lastUserInput: ""`), and nested `agy -p` all fire hooks.
      for (const ev of ['SessionStart', 'PreInvocation', 'PostInvocation', 'Stop']) {
        await postHook(sid1, ev, {
          conversationId: REV3, lastUserInput: '', transcriptPath: rev3Tp, workspacePaths: ws,
          fullyIdle: true, continuationActive: false, error: '', modelName: 'gemini-4-carbon-medium',
        });
        await postHook(sid1, ev, {
          conversationId: FORKED, lastUserInput: '', transcriptPath: forkedTp, workspacePaths: ws,
          fullyIdle: true, continuationActive: false, error: '', modelName: 'gemini-4-argon-medium',
        });
      }
      await postHook(sid1, 'SessionStart', {
        conversationId: NESTED, lastUserInput: 'Do not use any tools.', transcriptPath: nestedTp,
        workspacePaths: [path.join(stateDir, 'agy-hooks').replaceAll('\\', '/')], modelName: 'gemini-3.8-flash-high',
      });
      await postHook(sid1, 'Stop', {
        conversationId: NESTED, lastUserInput: 'Do not use any tools.', transcriptPath: nestedTp,
        workspacePaths: [path.join(stateDir, 'agy-hooks').replaceAll('\\', '/')], fullyIdle: true, error: '', modelName: 'gemini-3.8-flash-high',
      });

      // Primary session & task remain 100% anchored on MAIN!
      expect(store.getSession(sid1)?.nativeSessionId).toBe(MAIN);
      expect(store.getSession(sid1)?.transcriptPath).toBe(mainTp);
      expect(store.getSession(sid1)?.status).toBe('working');
      expect(store.getTask(taskId)?.phase).toBe('active');
      expect(store.cards()).toHaveLength(0);

      // Yet token usage still includes BOTH MAIN (1000+200) and REV3 (500+100)!
      const report = (await api('GET', '/api/usage')).json;
      expect(report.total.input + report.total.output).toBe(1800);

      // 4. Main wakes up when subagents complete, writes final synthesis, and emits terminal Stop (`fullyIdle: true`).
      const activeBeforeLoop = store.getTask(taskId)?.lastActiveAt ?? 0;
      fs.appendFileSync(mainTp, JSON.stringify({
        step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: nowIso, content: '三轮汇总完毕，请验收。',
      }) + '\n');
      await postHook(sid1, 'PreInvocation', { conversationId: MAIN, lastUserInput: '三角度评审', transcriptPath: mainTp, workspacePaths: ws, modelName: 'gemini-4-carbon-medium' });
      await postHook(sid1, 'Stop', { conversationId: MAIN, lastUserInput: '三角度评审', transcriptPath: mainTp, workspacePaths: ws, fullyIdle: true, continuationActive: false, error: '', modelName: 'gemini-4-carbon-medium' });
      // Mid-turn PreInvocation and Stop must NOT bump lastActiveAt (prevents sidebar rows jumping while agents work).
      expect(store.getTask(taskId)?.lastActiveAt).toBe(activeBeforeLoop);

      // A genuine follow-up user turn once idle (`needs_you` -> `working`) DOES bump lastActiveAt.
      await new Promise(r => setTimeout(r, 5));
      await postHook(sid1, 'PreInvocation', { conversationId: MAIN, lastUserInput: '再补一个单测', transcriptPath: mainTp, workspacePaths: ws, modelName: 'gemini-4-carbon-medium' });
      expect((store.getTask(taskId)?.lastActiveAt ?? 0) > activeBeforeLoop).toBe(true);
      await postHook(sid1, 'Stop', { conversationId: MAIN, lastUserInput: '再补一个单测', transcriptPath: mainTp, workspacePaths: ws, fullyIdle: true, continuationActive: false, error: '', modelName: 'gemini-4-carbon-medium' });

      expect(store.getSession(sid1)?.status).toBe('needs_you');
      expect(store.getTask(taskId)?.phase).toBe('review');
      expect(store.cards()).toHaveLength(2);
      expect(store.cards()[0].body).toContain('三轮汇总完毕，请验收。');

      // 5. Server restart / process exit -> clicking Resume passes `--conversation <MAIN>`, NOT reviewer-3!
      spawns[0].exit(0);
      const resumed = await api('POST', `/api/tasks/${taskId}/resume`, {});
      expect(resumed.status).toBe(200);
      expect(spawns[1].args.slice(0, 2)).toEqual(['--conversation', MAIN]);
      const sid2: string = resumed.json.session.id;

      // 6. Genuine interactive `/resume` inside agy TUI (fires PreInvocation with non-empty lastUserInput & full workspaces) tracks!
      await postHook(sid2, 'PreInvocation', {
        conversationId: SWITCHED, lastUserInput: '继续新会话', transcriptPath: switchedTp, workspacePaths: ws, modelName: 'gemini-4-carbon-medium',
      });
      expect(store.getSession(sid2)?.nativeSessionId).toBe(SWITCHED);

      // 7. Historical poisoned session in state.json (`nativeSessionId = REV3`) self-heals to MAIN on Resume!
      const poisonedTaskId = 'poisoned-task';
      const poisonedSid = 'poisoned-session';
      store.addTask({
        id: poisonedTaskId, projectId: proj.id, title: '旧污染任务', titleAuto: false, prompt: 'x', color: '#888',
        agent: 'agy', sessionId: poisonedSid, createdAt: Date.now(), phase: 'review', phaseSince: Date.now(),
      });
      const poisonedSession = {
        id: poisonedSid, taskId: poisonedTaskId, agent: 'agy' as const, nativeSessionId: REV3, resumable: true,
        transcriptPath: rev3Tp, status: 'exited' as const, statusSince: Date.now(), startedAt: Date.now(), exitCode: 0, cols: 120, rows: 36,
      };
      store.saveSession(poisonedSession);
      sessions.restore([poisonedSession]);

      const healed = await api('POST', `/api/tasks/${poisonedTaskId}/resume`, {});
      expect(healed.status).toBe(200);
      expect(spawns[2].args.slice(0, 2)).toEqual(['--conversation', MAIN]);

      // 8. A project folder agy does not trust yet is missing from workspacePaths (only agy-hooks + collab remain).
      //    The session is still the primary one: it gets the conversation id (resumable) and its Stop becomes a result.
      const UNTRUSTED = '413ef5ee-9aab-45e1-bc22-28731c5ac250';
      const untrustedTp = writeBrain(UNTRUSTED, [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: nowIso, content: '<USER_REQUEST>跑一批视频</USER_REQUEST>' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: nowIso, content: 'Colab 只分到 L4，任务未运行。' },
      ]);
      const fresh = (await api('POST', '/api/tasks', { projectId: proj.id, agent: 'agy', title: '新文件夹', prompt: '跑一批视频' })).json;
      const sidU: string = fresh.session.id;
      const wsU = [path.join(stateDir, 'agy-hooks'), path.join(stateDir, 'collab', proj.id)].map(p => p.replaceAll('\\', '/'));
      const base8 = { conversationId: UNTRUSTED, lastUserInput: '跑一批视频', transcriptPath: untrustedTp, workspacePaths: wsU, cwd: path.join(stateDir, 'agy-hooks') };
      await postHook(sidU, 'SessionStart', base8);
      await postHook(sidU, 'PreInvocation', base8);
      expect(store.getSession(sidU)?.nativeSessionId).toBe(UNTRUSTED);
      expect(store.getSession(sidU)?.status).toBe('working');
      await postHook(sidU, 'Stop', { ...base8, fullyIdle: true, continuationActive: false, error: '' });
      expect(store.getSession(sidU)?.status).toBe('needs_you');
      expect(store.getTask(fresh.task.id)?.phase).toBe('review');
      expect(store.cards().some(c => c.taskId === fresh.task.id && c.body.includes('Colab 只分到 L4'))).toBe(true);
    } finally {
      await sessions.killAll();
      await new Promise<void>(resolve => app.server.close(() => resolve()));
      if (prevAgy === undefined) delete process.env.AGY_CONFIG_DIR; else process.env.AGY_CONFIG_DIR = prevAgy;
      if (prevLocal === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = prevLocal;
      if (prevPath === undefined) delete process.env.PATH; else process.env.PATH = prevPath;
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  it('agyHookDisposition handles RateLimits and initial subagent guard', () => {
    expect(agyHookDisposition({ currentId: null, event: 'RateLimits', payload: {}, cwd: '/p', stateDir: '/s' })).toEqual({ kind: 'primary' });
    expect(agyHookDisposition({ currentId: null, event: 'SessionStart', payload: {}, cwd: '/p', stateDir: '/s' })).toEqual({ kind: 'ignore' });
  });
});

describe('shutdown & Windows ConPTY process-tree cleanup', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('POST /api/shutdown returns 202 with server pid', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-shutdown-'));
    const net = await import('node:net');
    const freePort = await new Promise<number>((resolve, reject) => {
      const srv = net.createServer();
      srv.listen(0, '127.0.0.1', () => {
        const p = (srv.address() as AddressInfo).port;
        srv.close(err => (err ? reject(err) : resolve(p)));
      });
    });
    const store = createFileStore(path.join(tmp, 'state.json'));
    const sessions = new SessionManager({ port: freePort, token: 't', stateDir: tmp });
    const usage = createUsage({
      stateDir: tmp,
      source: { sessions: () => sessions.list(), tasks: () => store.tasks(), projects: () => store.projects() },
    });
    const onShutdown = vi.fn();
    const app = createApp({ port: freePort, token: 't', store, sessions, stateDir: tmp, usage, onShutdown });
    await new Promise<void>(resolve => app.server.listen(freePort, '127.0.0.1', resolve));
    try {
      const res = await fetch(`http://127.0.0.1:${freePort}/api/shutdown`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(res.status).toBe(202);
      expect(await res.json()).toEqual({ pid: process.pid });
      await new Promise(r => setImmediate(r));
      expect(onShutdown).toHaveBeenCalledTimes(1);
    } finally {
      await sessions.killAll();
      await new Promise<void>(resolve => app.server.close(() => resolve()));
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  it.runIf(process.platform === 'win32')('killAll terminates real ConPTY tree and resolves promptly', async () => {
    vi.restoreAllMocks();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-conpty-kill-'));
    const binDir = path.join(tmp, 'bin');
    const pidFile = path.join(tmp, 'grandchild.pid');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(
      path.join(binDir, 'shoal.cmd'),
      `@echo off\r\n"%WORKBENCH_NODE%" -e "require('fs').writeFileSync(process.env.TEST_PID_FILE, String(process.pid)); setTimeout(() => {}, 30000);"\r\n`,
    );

    const prevPidFile = process.env.TEST_PID_FILE;
    process.env.TEST_PID_FILE = pidFile;

    const origSpawn = pty.spawn;
    let realProc: pty.IPty | undefined;
    vi.spyOn(pty, 'spawn').mockImplementation(((...args: Parameters<typeof pty.spawn>) => {
      realProc = origSpawn(...args);
      return realProc;
    }) as typeof pty.spawn);

    const mgr = new SessionManager({ port: 47898, token: 't', stateDir: tmp });
    let buf = '';
    const unsub = mgr.subscribe(m => {
      if (m.t === 'out') buf += m.d;
    });

    const waitFor = async (pred: () => boolean, timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs;
      while (!pred()) {
        if (Date.now() > deadline) throw new Error('timed out waiting for ConPTY state');
        await new Promise(r => setTimeout(r, 50));
      }
    };
    const isAlive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };

    try {
      const info = mgr.spawn({ taskId: 't-conpty', projectId: 'p-conpty', agent: 'fake', cwd: os.tmpdir(), prompt: '' });
      await waitFor(() => buf.includes('FAKE AGENT'));
      mgr.input(info.id, 'shoal hold\r');
      await waitFor(() => fs.existsSync(pidFile) && Number(fs.readFileSync(pidFile, 'utf8').trim()) > 0);
      const grandchildPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      expect(isAlive(realProc!.pid)).toBe(true);
      expect(isAlive(grandchildPid)).toBe(true);
      // node-pty's own lookup runs after the shell is gone and kills whatever console then owns the recycled PID
      const agent = (realProc as unknown as { _agent: { _getConsoleProcessList: () => Promise<number[]> } })._agent;
      const staleLookup = vi.spyOn(agent, '_getConsoleProcessList').mockResolvedValue([]);

      const started = Date.now();
      await mgr.killAll();
      expect(Date.now() - started).toBeLessThan(8000); // lists all processes twice, slow when the machine is busy
      expect(info.exitCode).not.toBeNull();
      await waitFor(() => !isAlive(realProc!.pid) && !isAlive(grandchildPid), 1500);
      expect(isAlive(realProc!.pid)).toBe(false);
      expect(isAlive(grandchildPid)).toBe(false);
      expect(staleLookup).not.toHaveBeenCalled();
    } finally {
      unsub();
      await mgr.killAll();
      if (prevPidFile === undefined) delete process.env.TEST_PID_FILE; else process.env.TEST_PID_FILE = prevPidFile;
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
    }
  });

  it.runIf(process.platform === 'win32')('killAll ends real ConPTY shells one at a time, because node-pty crashes when several exit together', async () => {
    vi.restoreAllMocks();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-conpty-serial-'));
    const origSpawn = pty.spawn;
    const procs: pty.IPty[] = [];
    vi.spyOn(pty, 'spawn').mockImplementation(((...args: Parameters<typeof pty.spawn>) => {
      const proc = origSpawn(...args);
      procs.push(proc);
      return proc;
    }) as typeof pty.spawn);
    const isAlive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const mgr = new SessionManager({ port: 47896, token: 't', stateDir: tmp });
    try {
      const infos = [0, 1, 2].map(i => mgr.spawn({ taskId: `t-${i}`, projectId: 'p', agent: 'fake', cwd: os.tmpdir(), prompt: '' }));
      const aliveAtExit: number[] = [];
      for (const proc of procs) {
        const agent = (proc as unknown as { _agent: { _$onProcessExit(code: number): void } })._agent;
        const orig = agent._$onProcessExit;
        agent._$onProcessExit = code => {
          aliveAtExit.push(procs.filter(p => p !== proc && isAlive(p.pid)).length);
          orig.call(agent, code);
        };
      }
      await mgr.killAll();
      expect(aliveAtExit).toEqual([2, 1, 0]);
      expect(infos.every(i => i.exitCode !== null)).toBe(true);
    } finally {
      await mgr.killAll();
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
    }
  }, 20_000);

  it.runIf(process.platform === 'win32')('killAll waits for sessions removed just before, and a shell that exits while waiting leaves no hidden child behind', async () => {
    vi.restoreAllMocks();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-conpty-removed-'));
    const pidFile = path.join(tmp, 'child.pid');
    fs.mkdirSync(path.join(tmp, 'bin'));
    fs.writeFileSync(
      path.join(tmp, 'bin', 'shoal.cmd'),
      `@echo off\r\n"%WORKBENCH_NODE%" -e "require('fs').writeFileSync(process.env.TEST_PID_FILE, String(process.pid)); setTimeout(() => {}, 30000);"\r\n`,
    );
    const prevPidFile = process.env.TEST_PID_FILE;
    process.env.TEST_PID_FILE = pidFile;
    const origSpawn = pty.spawn;
    const procs: pty.IPty[] = [];
    vi.spyOn(pty, 'spawn').mockImplementation(((...args: Parameters<typeof pty.spawn>) => {
      const proc = origSpawn(...args);
      procs.push(proc);
      return proc;
    }) as typeof pty.spawn);
    const isAlive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const mgr = new SessionManager({ port: 47895, token: 't', stateDir: tmp });
    let buf = '';
    const unsub = mgr.subscribe(m => { if (m.t === 'out') buf += m.d; });
    const waitFor = async (pred: () => boolean) => {
      const deadline = Date.now() + 8000;
      while (!pred()) {
        if (Date.now() > deadline) throw new Error('timed out waiting for ConPTY state');
        await new Promise(r => setTimeout(r, 50));
      }
    };
    try {
      const holder = mgr.spawn({ taskId: 't-0', projectId: 'p', agent: 'fake', cwd: os.tmpdir(), prompt: '' });
      await waitFor(() => buf.includes('FAKE AGENT'));
      mgr.input(holder.id, 'shoal hold\r');
      await waitFor(() => fs.existsSync(pidFile) && Number(fs.readFileSync(pidFile, 'utf8')) > 0);
      const child = Number(fs.readFileSync(pidFile, 'utf8'));
      const others = [1, 2].map(i => mgr.spawn({ taskId: `t-${i}`, projectId: 'p', agent: 'fake', cwd: os.tmpdir(), prompt: '' }));
      for (const s of [...others, holder]) void mgr.remove(s.id);
      // Hold up the first turn, so that the holder's shell can exit by itself while it is still waiting for its own
      const first = (procs[1] as unknown as { _agent: { _$onProcessExit(code: number): void } })._agent;
      const report = first._$onProcessExit;
      first._$onProcessExit = code => { setTimeout(() => report.call(first, code), 1500); };
      await waitFor(() => !isAlive(procs[1].pid));
      process.kill(procs[0].pid);
      await waitFor(() => !isAlive(procs[0].pid));
      expect(isAlive(child)).toBe(true);
      expect(isAlive(procs[2].pid)).toBe(true);
      await mgr.killAll();
      expect(procs.map(p => isAlive(p.pid))).toEqual([false, false, false]);
      await waitFor(() => !isAlive(child));
    } finally {
      unsub();
      await mgr.killAll();
      if (prevPidFile === undefined) delete process.env.TEST_PID_FILE; else process.env.TEST_PID_FILE = prevPidFile;
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
    }
  }, 40_000);

  it('addDescendants never claims a process that only inherited a recycled PID', () => {
    const p = (ppid: number, created: number) => ({ ppid, created });
    const procs = new Map([
      [11, p(10, 110)], [12, p(11, 120)], // child and grandchild of the dead shell 10
      [13, p(10, 210)], // started by whoever got PID 10 after the shell died at 200
      [14, p(10, 90)], // left behind by an earlier owner of PID 10
      [20, p(1, 300)], [21, p(20, 310)], // PID 20 used to be a child of the shell and now belongs to someone else
    ]);
    const known = new Map([[10, 100], [20, 130]]);
    addDescendants(known, procs, 200);
    expect([...known.keys()].sort((a, b) => a - b)).toEqual([10, 11, 12, 20]);
  });

  it('interactiveInput paces arrow/choice keys, honors DECCKM mode, submits write-in text, and never pollutes hasTerminalDraft', async () => {
    vi.useFakeTimers();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-interactive-'));
    const writes: string[] = [];
    let dataCb: (d: string) => void = () => {};
    let exitCb: (e: { exitCode: number }) => void = () => {};
    vi.spyOn(pty, 'spawn').mockImplementation((() => ({
      pid: 9010, cols: 120, rows: 36, process: 'agy', handleFlowControl: false,
      onData: (cb: (d: string) => void) => { dataCb = cb; return { dispose() {} }; },
      onExit: (cb: (e: { exitCode: number }) => void) => { exitCb = cb; return { dispose() {} }; },
      write: (d: string) => { writes.push(d); },
      resize() {}, kill() { exitCb({ exitCode: 0 }); },
      pause() {}, resume() {}, clear() {},
    })) as typeof pty.spawn);

    const mgr = new SessionManager({ port: 47899, token: 't', stateDir: tmp });
    try {
      const s = mgr.spawn({ taskId: 'tq', projectId: 'p1', agent: 'fake', cwd: tmp, prompt: '' });
      mgr.hook({ sessionId: s.id, agent: 'fake', event: 'SessionStart', at: Date.now(), payload: { session_id: 'nq' } });
      mgr.hook({ sessionId: s.id, agent: 'fake', event: 'UserPromptSubmit', at: Date.now(), payload: { session_id: 'nq' } });
      dataCb('\x1b[?2004h');

      // Normal cursor mode + space toggle must NEVER set hasTerminalDraft.
      expect(mgr.interactiveInput(s.id, { keys: ['down', 'down', 'space'] })).toBe(true);
      expect(writes).toEqual(['\x1b[B']);
      await vi.advanceTimersByTimeAsync(100);
      expect(writes).toEqual(['\x1b[B', '\x1b[B', ' ']);
      expect(mgr.list().find(x => x.id === s.id)?.hasTerminalDraft).toBeUndefined();

      // Application cursor keys mode (?1h) switches arrows to SS3 (\x1bOB / \x1bOA).
      writes.length = 0;
      dataCb('\x1b[?1h');
      expect(mgr.interactiveInput(s.id, { keys: ['up', 'enter'] })).toBe(true);
      await vi.advanceTimersByTimeAsync(60);
      expect(writes).toEqual(['\x1bOA', '\r']);
      dataCb('\x1b[?1l');

      // Write-in text + submit uses bracketed paste and enterReady() paste-settle delay (never < 300ms / 120ms Codex window)
      // without polluting hasTerminalDraft, and emits ok: true ONLY after Enter is actually written.
      writes.length = 0;
      const writeInDone: Array<{ ok: boolean; reason?: string }> = [];
      expect(mgr.interactiveInput(s.id, { text: '自定义暗金龙焰', submit: true }, r => writeInDone.push(r))).toBe(true);
      expect(writes).toEqual(['\x1b[200~自定义暗金龙焰\x1b[201~']);
      await vi.advanceTimersByTimeAsync(120);
      // Enter MUST NOT fire prematurely inside the 120ms paste-burst suppression window, and ok: true is still pending.
      expect(writes).toEqual(['\x1b[200~自定义暗金龙焰\x1b[201~']);
      expect(writeInDone).toEqual([]);
      // Simulate PTY echoing the pasted text at t=120ms -> echo-quiet adds 150ms, past the 300ms floor -> fires by 320ms.
      dataCb('自定义暗金龙焰');
      await vi.advanceTimersByTimeAsync(220);
      expect(writes).toEqual(['\x1b[200~自定义暗金龙焰\x1b[201~', '\r']);
      expect(writeInDone).toEqual([{ ok: true }]);
      expect(mgr.list().find(x => x.id === s.id)?.hasTerminalDraft).toBeUndefined();

      // PermissionRequest for AskUserQuestion / request_user_input must NOT set blocked='permission' or reject interactiveInput,
      // while still pausing automatic queue delivery until the turn resumes/stops.
      writes.length = 0;
      mgr.hook({
        sessionId: s.id,
        agent: 'claude',
        event: 'PermissionRequest',
        at: Date.now(),
        payload: { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: '可以提交吗？' }] } },
      });
      expect(mgr.list().find(x => x.id === s.id)?.blocked).toBeUndefined();
      expect(mgr.list().find(x => x.id === s.id)?.status).toBe('needs_you');
      const askDone: Array<{ ok: boolean; reason?: string }> = [];
      expect(mgr.interactiveInput(s.id, { keys: ['down', 'enter'] }, r => askDone.push(r))).toBe(true);
      await vi.advanceTimersByTimeAsync(100);
      expect(writes).toEqual(['\x1b[B', '\r']);
      expect(askDone).toEqual([{ ok: true }]);

      // Queued message must NOT auto-paste into the open AskUserQuestion picker (even after a permission Notification reminder),
      // and must deliver once Stop clears questionWaiting.
      writes.length = 0;
      expect(mgr.enqueue(s.id, 'queued-after-question')).toBe(true);
      mgr.hook({ sessionId: s.id, agent: 'claude', event: 'Notification', at: Date.now(), payload: { notification_type: 'permission_prompt' } });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(writes).toEqual([]);
      mgr.hook({ sessionId: s.id, agent: 'claude', event: 'Stop', at: Date.now(), payload: {} });
      await vi.advanceTimersByTimeAsync(6_000);
      expect(writes.join('')).toContain('queued-after-question');

      // PermissionRequest arriving during the Write-in enterReady() settle wait aborts before Enter is ever written!
      writes.length = 0;
      const writeInAborted: Array<{ ok: boolean; reason?: string }> = [];
      expect(mgr.interactiveInput(s.id, { text: '会被权限框打断的文本', submit: true }, r => writeInAborted.push(r))).toBe(true);
      expect(writes).toEqual(['\x1b[200~会被权限框打断的文本\x1b[201~']);
      await vi.advanceTimersByTimeAsync(100);
      mgr.hook({ sessionId: s.id, agent: 'fake', event: 'PermissionRequest', at: Date.now(), payload: {} });
      await vi.advanceTimersByTimeAsync(400);
      expect(writes).toEqual(['\x1b[200~会被权限框打断的文本\x1b[201~']);
      expect(writeInAborted).toEqual([{ ok: false, reason: 'blocked' }]);
      mgr.hook({ sessionId: s.id, agent: 'fake', event: 'UserPromptSubmit', at: Date.now(), payload: { session_id: 'nq' } });

      // Invalid keys or oversized batches are rejected cleanly with exact reasons.
      const invalidResults: Array<{ ok: boolean; reason?: string }> = [];
      expect(mgr.interactiveInput(s.id, { keys: ['bad-key' as never] }, r => invalidResults.push(r))).toBe(false);
      expect(mgr.interactiveInput(s.id, { keys: Array(40).fill('down') }, r => invalidResults.push(r))).toBe(false);
      expect(mgr.interactiveInput(s.id, { text: 'x'.repeat(32_001), submit: true }, r => invalidResults.push(r))).toBe(false);
      expect(invalidResults).toEqual([
        { ok: false, reason: 'invalid' },
        { ok: false, reason: 'invalid' },
        { ok: false, reason: 'too-large' },
      ]);

      // Split-chunk DECCKM (?1h) and mid-batch switch (?1h -> ?1l) encode each arrow step lazily right before write.
      writes.length = 0;
      const decckmDone: Array<{ ok: boolean; reason?: string }> = [];
      dataCb('\x1b[?');
      dataCb('1h');
      expect(mgr.interactiveInput(s.id, { keys: ['down', 'down', 'enter'] }, r => decckmDone.push(r))).toBe(true);
      expect(writes).toEqual(['\x1bOB']);
      dataCb('\x1b[?1l');
      await vi.advanceTimersByTimeAsync(100);
      expect(writes).toEqual(['\x1bOB', '\x1b[B', '\r']);
      expect(decckmDone).toEqual([{ ok: true }]);

      // Single-flight mutex: a concurrent interactiveInput while a batch is in flight is rejected as `busy` (never queued).
      writes.length = 0;
      const firstBatch: Array<{ ok: boolean; reason?: string }> = [];
      const secondBatch: Array<{ ok: boolean; reason?: string }> = [];
      expect(mgr.interactiveInput(s.id, { keys: ['down', 'enter'] }, r => firstBatch.push(r))).toBe(true);
      expect(mgr.interactiveInput(s.id, { keys: ['down', 'enter'] }, r => secondBatch.push(r))).toBe(false);
      expect(secondBatch).toEqual([{ ok: false, reason: 'busy' }]);
      await vi.advanceTimersByTimeAsync(100);
      expect(writes).toEqual(['\x1b[B', '\r']);
      expect(firstBatch).toEqual([{ ok: true }]);

      // Mid-batch PermissionRequest aborts remaining steps immediately so Enter NEVER answers a newly opened permission dialog.
      writes.length = 0;
      const permAborted: Array<{ ok: boolean; reason?: string }> = [];
      expect(mgr.interactiveInput(s.id, { keys: ['down', 'enter'] }, r => permAborted.push(r))).toBe(true);
      expect(writes).toEqual(['\x1b[B']);
      mgr.hook({ sessionId: s.id, agent: 'fake', event: 'PermissionRequest', at: Date.now(), payload: {} });
      await vi.advanceTimersByTimeAsync(100);
      expect(writes).toEqual(['\x1b[B']);
      expect(permAborted).toEqual([{ ok: false, reason: 'blocked' }]);
      // While permBlocked, new interactiveInput calls are rejected as `blocked`.
      const blockedRes: Array<{ ok: boolean; reason?: string }> = [];
      expect(mgr.interactiveInput(s.id, { keys: ['enter'] }, r => blockedRes.push(r))).toBe(false);
      expect(blockedRes).toEqual([{ ok: false, reason: 'blocked' }]);

      // Clear permBlocked via Stop -> ready, enqueue a normal message so enterTimer is active,
      // and verify interactiveInput is rejected as `busy` without prematurely submitting or marking the message uncertain.
      mgr.hook({ sessionId: s.id, agent: 'fake', event: 'Stop', at: Date.now(), payload: {} });
      await vi.advanceTimersByTimeAsync(6000);
      writes.length = 0;
      expect(mgr.enqueue(s.id, 'normal message', { immediate: true })).toBe(true);
      await vi.advanceTimersByTimeAsync(260);
      expect(writes).toEqual(['\x1b[200~normal message\x1b[201~']);
      const busyDuringEnter: Array<{ ok: boolean; reason?: string }> = [];
      expect(mgr.interactiveInput(s.id, { keys: ['enter'] }, r => busyDuringEnter.push(r))).toBe(false);
      expect(busyDuringEnter).toEqual([{ ok: false, reason: 'busy' }]);
      // Normal message's delayed Enter still completes cleanly!
      await vi.advanceTimersByTimeAsync(400);
      expect(writes).toEqual(['\x1b[200~normal message\x1b[201~', '\r']);
      expect(mgr.getPendingInputs(s.id).some(p => p.state === 'uncertain')).toBe(false);

      // Pending steps stop immediately and report `exited` if the PTY exits mid-sequence.
      mgr.hook({ sessionId: s.id, agent: 'fake', event: 'UserPromptSubmit', at: Date.now(), payload: { session_id: 'nq' } });
      writes.length = 0;
      const exitAborted: Array<{ ok: boolean; reason?: string }> = [];
      expect(mgr.interactiveInput(s.id, { keys: ['down', 'down', 'enter'] }, r => exitAborted.push(r))).toBe(true);
      expect(writes).toEqual(['\x1b[B']);
      exitCb({ exitCode: 0 });
      await vi.advanceTimersByTimeAsync(200);
      expect(writes).toEqual(['\x1b[B']);
      expect(exitAborted).toEqual([{ ok: false, reason: 'exited' }]);
    } finally {
      await mgr.killAll();
      vi.useRealTimers();
      vi.restoreAllMocks();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Windows ConPTY 4096-byte boundary chunking & paste closure', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('splitConptyChunks keeps <=2048B single-chunk, splits >2048B into <=1024B chunks, keeps ECMA-48/CODEX_NEWLINE intact, hard-caps oversized escapes, and isolates PASTE_END', () => {
    expect(splitConptyChunks('')).toEqual([]);
    const short = '\x1b[200~短消息 hello\x1b[201~';
    expect(splitConptyChunks(short)).toEqual([short]);
    const exactSingleLimit = '\x1b[200~' + 'a'.repeat(CONPTY_SINGLE_WRITE_MAX_BYTES - 12) + '\x1b[201~';
    expect(Buffer.byteLength(exactSingleLimit, 'utf8')).toBe(CONPTY_SINGLE_WRITE_MAX_BYTES);
    expect(splitConptyChunks(exactSingleLimit)).toEqual([exactSingleLimit]);

    // 4097-byte bracketed paste with mixed Chinese, 4-byte emoji surrogate pairs, and PASTE_END straddling byte 4096.
    const body = '评审结论：🚀' + '中'.repeat(1300) + 'a'.repeat(10);
    const pad = 4097 - 12 - Buffer.byteLength(body, 'utf8');
    expect(pad).toBeGreaterThan(0);
    const exact4097 = pasteFrame(body + 'x'.repeat(pad), true);
    expect(Buffer.byteLength(exact4097, 'utf8')).toBe(4097);
    const chunks = splitConptyChunks(exact4097);
    expect(chunks.length).toBeGreaterThanOrEqual(5); // 4 body chunks (<=1024B each) + isolated PASTE_END
    expect(chunks.join('')).toBe(exact4097);
    expect(chunks.at(-1)).toBe('\x1b[201~');
    for (const c of chunks) {
      expect(Buffer.byteLength(c, 'utf8')).toBeLessThanOrEqual(CONPTY_WRITE_CHUNK_BYTES);
      expect(Buffer.from(c, 'utf8').toString('utf8')).toBe(c);
    }

    // CODEX_NEWLINE positioned right across the 1024-byte split boundary must remain completely intact in one chunk.
    const codexFrame = pasteFrame('a'.repeat(1010) + '\n' + 'b'.repeat(1200), true, CODEX_NEWLINE);
    const codexChunks = splitConptyChunks(codexFrame);
    expect(codexChunks.join('')).toBe(codexFrame);
    expect(codexChunks.some(c => c.includes(CODEX_NEWLINE))).toBe(true);
    expect(codexChunks.at(-1)).toBe('\x1b[201~');

    // ECMA-48 nF sequences (`\x1b(B`, `\x1b)0`) near a chunk boundary must never be split between `\x1b(` and `B`.
    const nfPayload = 'x'.repeat(1022) + '\x1b(B' + 'y'.repeat(1022) + '\x1b)0' + 'z'.repeat(200);
    const nfChunks = splitConptyChunks(nfPayload);
    expect(nfChunks.join('')).toBe(nfPayload);
    expect(nfChunks.some(c => c.includes('\x1b(B'))).toBe(true);
    expect(nfChunks.some(c => c.includes('\x1b)0'))).toBe(true);
    for (const c of nfChunks) expect(Buffer.byteLength(c, 'utf8')).toBeLessThanOrEqual(CONPTY_WRITE_CHUNK_BYTES);

    // Valid atomic escape sequence between 1025B and 4096B (e.g. 1505B OSC) must stay completely intact in its own chunk.
    const validOsc1505 = `\x1b]0;${'t'.repeat(1500)}\x07`;
    expect(Buffer.byteLength(validOsc1505, 'utf8')).toBe(1505);
    const oscPayload = 'a'.repeat(1100) + validOsc1505;
    const oscChunks = splitConptyChunks(oscPayload);
    expect(oscChunks.join('')).toBe(oscPayload);
    expect(oscChunks.map(c => Buffer.byteLength(c, 'utf8'))).toEqual([1024, 76, 1505]);
    expect(oscChunks[2]).toBe(validOsc1505);

    // Oversized (>4096B) single CSI or OSC sequence must still obey the chunk byte cap (never emit a >4096B chunk).
    const giantCsi = `\x1b[${'1;'.repeat(2047)}m`;
    const giantOsc = `\x1b]0;${'t'.repeat(4093)}\x07`;
    for (const giant of [giantCsi, giantOsc]) {
      expect(Buffer.byteLength(giant, 'utf8')).toBeGreaterThan(4096);
      const gc = splitConptyChunks(giant);
      expect(gc.join('')).toBe(giant);
      expect(gc.length).toBeGreaterThanOrEqual(4);
      for (const c of gc) expect(Buffer.byteLength(c, 'utf8')).toBeLessThanOrEqual(CONPTY_WRITE_CHUNK_BYTES);
    }
  });

  it('paces >2048B deliver/interactive/input writes, protects against mid-paste Enter/errors/PermissionRequest/exit, and arms systemInjectedPending only at Enter', async () => {
    vi.useFakeTimers();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-conpty-chunk-'));
    const writes: string[] = [];
    let dataCb: (d: string) => void = () => {};
    let exitCb: (e: { exitCode: number }) => void = () => {};
    let failNextWrite = false;
    vi.spyOn(pty, 'spawn').mockImplementation((() => ({
      pid: 9020, cols: 120, rows: 36, process: 'agy', handleFlowControl: false,
      onData: (cb: (d: string) => void) => { dataCb = cb; return { dispose() {} }; },
      onExit: (cb: (e: { exitCode: number }) => void) => { exitCb = cb; return { dispose() {} }; },
      write: (d: string) => {
        if (failNextWrite) { failNextWrite = false; throw new Error('synthetic mid-chunk error'); }
        writes.push(d);
      },
      resize() {}, kill() { exitCb({ exitCode: 0 }); },
      pause() {}, resume() {}, clear() {},
    })) as typeof pty.spawn);

    const mgr = new SessionManager({ port: 47899, token: 't', stateDir: tmp, conptyChunking: true });
    try {
      const s = mgr.spawn({ taskId: 'tc', projectId: 'p1', agent: 'agy', cwd: tmp, prompt: '' });
      dataCb('\x1b[?2004h');
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'SessionStart', at: Date.now(), payload: { conversationId: 'conv-1', workspacePaths: [tmp, path.join(tmp, 'agy-hooks')] } });
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-1', fullyIdle: true } });
      await vi.advanceTimersByTimeAsync(2000);

      // 1. 4097-byte system relay delivers 4 <=1024B body chunks + isolated PASTE_END (50ms pause) -> Enter after ENTER_DELAY_MS;
      //    a late PreInvocation from a prior turn arriving BEFORE Enter must NOT steal systemInjectedPending!
      const text4097 = 'x'.repeat(4097 - 12);
      const expectedChunks = splitConptyChunks(`\x1b[200~${text4097}\x1b[201~`);
      expect(expectedChunks).toHaveLength(5);
      let delivered = false;
      expect(mgr.enqueue(s.id, text4097, { system: true, onDelivered: () => { delivered = true; } })).toBe(true);
      await vi.advanceTimersByTimeAsync(250);
      expect(writes).toHaveLength(1);
      expect(writes[0].startsWith('\x1b[200~')).toBe(true);
      expect(mgr.interactiveInput(s.id, { keys: ['enter'] })).toBe(false);
      // Terminal focus/mouse reports arriving mid-paste must NOT be interleaved into the open paste!
      mgr.input(s.id, '\x1b[I\x1b[<0;1;1M');
      expect(writes).toHaveLength(1);

      // Late PreInvocation before `\r` must NOT consume this delivery's systemInjected marker.
      const lateHk = mgr.hook({ sessionId: s.id, agent: 'agy', event: 'PreInvocation', at: Date.now(), payload: { conversationId: 'conv-1' } });
      expect(lateHk).toEqual({ userTurn: true });

      // Advance through body chunks 1..3 (3 * CONPTY_WRITE_GAP_MS).
      for (let idx = 1; idx < 4; idx++) {
        await vi.advanceTimersByTimeAsync(CONPTY_WRITE_GAP_MS);
        expect(writes).toHaveLength(idx + 1);
      }
      // Isolated PASTE_END waits CONPTY_PASTE_END_GAP_MS before firing.
      await vi.advanceTimersByTimeAsync(CONPTY_PASTE_END_GAP_MS - 1);
      expect(writes).toHaveLength(4);
      await vi.advanceTimersByTimeAsync(1);
      expect(writes).toHaveLength(5);
      expect(writes[4]).toBe('\x1b[201~');
      expect(writes.join('')).toBe(`\x1b[200~${text4097}\x1b[201~`);
      expect(delivered).toBe(false);

      // Enter waits full ENTER_DELAY_MS AFTER PASTE_END was written.
      await vi.advanceTimersByTimeAsync(250);
      expect(writes).toHaveLength(5);
      await vi.advanceTimersByTimeAsync(60);
      expect(writes).toHaveLength(6);
      expect(writes[5]).toBe('\r');
      expect(delivered).toBe(true);
      // Real PreInvocation after `\r` still gets systemInjected: true!
      const realHk = mgr.hook({ sessionId: s.id, agent: 'agy', event: 'PreInvocation', at: Date.now(), payload: { conversationId: 'conv-1' } });
      expect(realHk).toEqual({ userTurn: false, systemInjected: true });

      // 2a. Mid-chunk user typing `'z'` closes open paste with `\x1b[201~`, marks uncertain + hasDraft, then writes `'z'`.
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-1', fullyIdle: true } });
      await vi.advanceTimersByTimeAsync(2500);
      writes.length = 0;
      expect(mgr.enqueue(s.id, text4097, { immediate: true })).toBe(true);
      await vi.advanceTimersByTimeAsync(250);
      expect(writes).toHaveLength(1);
      mgr.input(s.id, 'z');
      expect(writes).toEqual([writes[0], '\x1b[201~', 'z']);
      await vi.advanceTimersByTimeAsync(1000);
      expect(writes).toHaveLength(3);
      expect(mgr.list().find(x => x.id === s.id)?.hasTerminalDraft).toBe(true);
      expect(mgr.getPendingInputs(s.id).at(-1)).toMatchObject({ state: 'uncertain', reason: 'interrupted' });

      // 2b. Mid-chunk user Enter (`\r`) closes open paste, keeps hasDraft = true, and NEVER writes `\r` (never submits truncated delivery!).
      mgr.input(s.id, '\r');
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-1', fullyIdle: true } });
      await vi.advanceTimersByTimeAsync(5500);
      writes.length = 0;
      expect(mgr.enqueue(s.id, text4097, { immediate: true })).toBe(true);
      await vi.advanceTimersByTimeAsync(250);
      expect(writes).toHaveLength(1);
      mgr.input(s.id, '\r');
      expect(writes).toEqual([writes[0], '\x1b[201~']); // NO `\r` written!
      await vi.advanceTimersByTimeAsync(1000);
      expect(writes).toHaveLength(2);
      expect(mgr.list().find(x => x.id === s.id)?.hasTerminalDraft).toBe(true);
      expect(mgr.getPendingInputs(s.id).at(-1)).toMatchObject({ state: 'uncertain', reason: 'interrupted' });

      // 2c. Mid-chunk batched user input (`next\r`) closes open paste, strips `\r` (never submits truncated delivery!), forwards only `next`, and keeps hasDraft = true.
      mgr.input(s.id, '\r');
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-1', fullyIdle: true } });
      await vi.advanceTimersByTimeAsync(5500);
      writes.length = 0;
      expect(mgr.enqueue(s.id, text4097, { immediate: true })).toBe(true);
      await vi.advanceTimersByTimeAsync(250);
      expect(writes).toHaveLength(1);
      mgr.input(s.id, 'next\r');
      expect(writes).toEqual([writes[0], '\x1b[201~', 'next']); // `\r` stripped!
      await vi.advanceTimersByTimeAsync(1000);
      expect(writes).toHaveLength(3);
      expect(mgr.list().find(x => x.id === s.id)?.hasTerminalDraft).toBe(true);
      expect(mgr.getPendingInputs(s.id).at(-1)).toMatchObject({ state: 'uncertain', reason: 'interrupted' });

      // 3. Mid-chunk PermissionRequest closes open paste with `\x1b[201~` and drops remaining chunks.
      mgr.input(s.id, '\r');
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-1', fullyIdle: true } });
      await vi.advanceTimersByTimeAsync(5500);
      writes.length = 0;
      expect(mgr.enqueue(s.id, text4097, { system: true })).toBe(true);
      await vi.advanceTimersByTimeAsync(250);
      expect(writes).toHaveLength(1);
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'PermissionRequest', at: Date.now(), payload: { conversationId: 'conv-1' } });
      expect(writes).toEqual([writes[0], '\x1b[201~']);
      await vi.advanceTimersByTimeAsync(1000);
      expect(writes).toHaveLength(2);
      expect(mgr.list().find(x => x.id === s.id)?.hasTerminalDraft).toBe(true);

      // 4. Recoverable mid-chunk write failure still closes open paste (`\x1b[201~`), marks failed/write-error + hasTerminalDraft, so subsequent sendDraft() submits cleanly!
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-1', fullyIdle: true } });
      mgr.input(s.id, '\r');
      await vi.advanceTimersByTimeAsync(5500);
      writes.length = 0;
      expect(mgr.enqueue(s.id, text4097, { immediate: true })).toBe(true);
      await vi.advanceTimersByTimeAsync(250);
      expect(writes).toHaveLength(1);
      failNextWrite = true; // only chunk 1 fails; PASTE_END recovery succeeds
      await vi.advanceTimersByTimeAsync(CONPTY_WRITE_GAP_MS);
      await vi.advanceTimersByTimeAsync(1000);
      expect(writes).toEqual([writes[0], '\x1b[201~']);
      expect(mgr.list().find(x => x.id === s.id)?.hasTerminalDraft).toBe(true);
      expect(mgr.getPendingInputs(s.id).at(-1)).toMatchObject({ state: 'failed', reason: 'write-error' });
      const draftSeq = mgr.list().find(x => x.id === s.id)!.terminalDraftSeq!;
      expect(mgr.sendDraft(s.id, draftSeq)).toMatchObject({ ok: true });
      expect(writes).toEqual([writes[0], '\x1b[201~', '\r']);

      // 5. Large interactiveInput write-in (>2048B) paces chunks and closes paste on PermissionRequest abort.
      await vi.advanceTimersByTimeAsync(200);
      writes.length = 0;
      const wiDone: Array<{ ok: boolean; reason?: string }> = [];
      expect(mgr.interactiveInput(s.id, { text: text4097, submit: true }, r => wiDone.push(r))).toBe(true);
      expect(writes).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(3 * CONPTY_WRITE_GAP_MS + CONPTY_PASTE_END_GAP_MS);
      expect(writes).toHaveLength(5);
      expect(writes[4]).toBe('\x1b[201~');
      await vi.advanceTimersByTimeAsync(320);
      expect(writes).toHaveLength(6);
      expect(writes[5]).toBe('\r');
      expect(wiDone).toEqual([{ ok: true }]);

      writes.length = 0;
      const wiAborted: Array<{ ok: boolean; reason?: string }> = [];
      expect(mgr.interactiveInput(s.id, { text: text4097, submit: true }, r => wiAborted.push(r))).toBe(true);
      expect(writes).toHaveLength(1);
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'PermissionRequest', at: Date.now(), payload: { conversationId: 'conv-1' } });
      expect(writes).toEqual([writes[0], '\x1b[201~']);
      expect(wiAborted).toEqual([{ ok: false, reason: 'blocked' }]);

      // 6a. Terminal input() >2048B paste + immediate Enter keeps hasTerminalDraft locked until Enter actually writes, and preserves strict FIFO ordering.
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-1', fullyIdle: true } });
      writes.length = 0;
      const bigTermPaste = `\x1b[200~${text4097}\x1b[201~`;
      mgr.input(s.id, bigTermPaste);
      mgr.input(s.id, '\r');
      expect(writes).toHaveLength(1);
      expect(mgr.list().find(x => x.id === s.id)?.hasTerminalDraft).toBe(true); // NOT cleared prematurely!
      await vi.advanceTimersByTimeAsync(3 * CONPTY_WRITE_GAP_MS + CONPTY_PASTE_END_GAP_MS + CONPTY_WRITE_GAP_MS);
      expect(writes).toHaveLength(6);
      expect(writes.slice(0, 5).join('')).toBe(bigTermPaste);
      expect(writes[4]).toBe('\x1b[201~');
      expect(writes[5]).toBe('\r');
      expect(mgr.list().find(x => x.id === s.id)?.hasTerminalDraft).toBeUndefined();

      // 6b. If PermissionRequest cancels a terminal paste with queued Enter before Enter writes, paste closes and hasTerminalDraft stays true (blocking next auto-delivery!).
      writes.length = 0;
      mgr.input(s.id, bigTermPaste);
      mgr.input(s.id, '\r');
      expect(writes).toHaveLength(1);
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'PermissionRequest', at: Date.now(), payload: { conversationId: 'conv-1' } });
      expect(writes).toEqual([writes[0], '\x1b[201~']);
      expect(mgr.list().find(x => x.id === s.id)?.hasTerminalDraft).toBe(true);
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-1', fullyIdle: true } });
      expect(mgr.enqueue(s.id, 'must-not-collide-with-residual-draft', { system: true })).toBe(true);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(writes).toHaveLength(2); // blocked by hasTerminalDraft!

      // 6c. Sequential `longPaste` -> `\r` -> `'z'` with UserPromptSubmit firing right after `\r` writes must STILL mark hasTerminalDraft = true when `'z'` writes (blocking next auto-delivery!).
      mgr.input(s.id, '\x03');
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-1', fullyIdle: true } });
      await vi.advanceTimersByTimeAsync(2000);
      writes.length = 0;
      mgr.input(s.id, bigTermPaste);
      mgr.input(s.id, '\r');
      mgr.input(s.id, 'z');
      expect(writes).toHaveLength(1);
      // Advance through bigTermPaste chunks + PASTE_END + `\r` (stopping right before `'z'` writes).
      await vi.advanceTimersByTimeAsync(3 * CONPTY_WRITE_GAP_MS + CONPTY_PASTE_END_GAP_MS + CONPTY_WRITE_GAP_MS);
      expect(writes).toHaveLength(6);
      expect(writes[5]).toBe('\r');
      // CLI handles `\r` and fires PreInvocation/UserPromptSubmit before `'z'` is written 20ms later.
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'PreInvocation', at: Date.now(), payload: { conversationId: 'conv-1' } });
      expect(mgr.list().find(x => x.id === s.id)?.hasTerminalDraft).toBeUndefined();
      // 20ms later `'z'` writes to PTY -> hasTerminalDraft MUST become true!
      await vi.advanceTimersByTimeAsync(CONPTY_WRITE_GAP_MS);
      expect(writes).toHaveLength(7);
      expect(writes[6]).toBe('z');
      expect(mgr.list().find(x => x.id === s.id)?.hasTerminalDraft).toBe(true);
      // After turn stops + quiet period, queued delivery must NOT auto-submit on top of `'z'`!
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-1', fullyIdle: true } });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(writes).toHaveLength(7);

      // 6d. Ctrl+C during terminal >2048B paste cancels remaining chunks, closes paste, clears draft, and writes Ctrl+C immediately.
      writes.length = 0;
      mgr.input(s.id, bigTermPaste);
      expect(writes).toHaveLength(1);
      mgr.input(s.id, '\x03');
      expect(writes).toEqual([writes[0], '\x1b[201~', '\x03']);
      expect(mgr.list().find(x => x.id === s.id)?.hasTerminalDraft).toBeUndefined();
      await vi.advanceTimersByTimeAsync(500);
      expect(writes).toHaveLength(3);

      // 7. Process exit mid-chunk cancels active pasteWriter cleanly with zero extra writes or throws.
      writes.length = 0;
      mgr.input(s.id, bigTermPaste);
      expect(writes).toHaveLength(1);
      exitCb({ exitCode: 0 });
      await vi.advanceTimersByTimeAsync(1000);
      expect(writes).toHaveLength(1);
    } finally {
      await mgr.killAll();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('conptyChunking: false preserves single-call synchronous write on non-Windows', async () => {
    vi.useFakeTimers();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-posix-write-'));
    const writes: string[] = [];
    let dataCb: (d: string) => void = () => {};
    let exitCb: (e: { exitCode: number }) => void = () => {};
    vi.spyOn(pty, 'spawn').mockImplementation((() => ({
      pid: 9021, cols: 120, rows: 36, process: 'agy', handleFlowControl: false,
      onData: (cb: (d: string) => void) => { dataCb = cb; return { dispose() {} }; },
      onExit: (cb: (e: { exitCode: number }) => void) => { exitCb = cb; return { dispose() {} }; },
      write: (d: string) => { writes.push(d); },
      resize() {}, kill() { exitCb({ exitCode: 0 }); },
      pause() {}, resume() {}, clear() {},
    })) as typeof pty.spawn);

    const mgr = new SessionManager({ port: 47899, token: 't', stateDir: tmp, conptyChunking: false });
    try {
      const s = mgr.spawn({ taskId: 'tp', projectId: 'p1', agent: 'agy', cwd: tmp, prompt: '' });
      dataCb('\x1b[?2004h');
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'SessionStart', at: Date.now(), payload: { conversationId: 'conv-p', workspacePaths: [tmp, path.join(tmp, 'agy-hooks')] } });
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-p', fullyIdle: true } });
      await vi.advanceTimersByTimeAsync(2000);
      const text4097 = 'x'.repeat(4097 - 12);
      expect(mgr.enqueue(s.id, text4097, { system: true })).toBe(true);
      await vi.advanceTimersByTimeAsync(250);
      expect(writes).toEqual([`\x1b[200~${text4097}\x1b[201~`]);
      await vi.advanceTimersByTimeAsync(320);
      expect(writes).toEqual([`\x1b[200~${text4097}\x1b[201~`, '\r']);
    } finally {
      await mgr.killAll();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === 'win32')('real Windows ConPTY submits 4097B, 8193B, 20481B, 65537B pastes and 4094B-boundary CODEX_NEWLINE intact', async () => {
    vi.restoreAllMocks();
    const http = await import('node:http');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-conpty-paste-'));
    const submitted: string[] = [];
    let mgrRef: SessionManager | null = null;
    const hookSrv = http.createServer((req, res) => {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        if (req.url === '/hook') {
          try {
            const parsed = JSON.parse(body);
            mgrRef?.hook(parsed);
            if (parsed.event === 'UserPromptSubmit' && typeof parsed.payload?.prompt === 'string') {
              submitted.push(parsed.payload.prompt);
            }
          } catch { /* ignore */ }
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      });
    });
    await new Promise<void>(r => hookSrv.listen(0, '127.0.0.1', () => r()));
    const port = (hookSrv.address() as AddressInfo).port;
    const mgr = new SessionManager({ port, token: 't', stateDir: tmp });
    mgrRef = mgr;

    const waitFor = async (pred: () => boolean, timeoutMs = 15_000) => {
      const deadline = Date.now() + timeoutMs;
      while (!pred()) {
        if (Date.now() > deadline) throw new Error('timed out waiting for real ConPTY bracketed paste submission');
        await new Promise(r => setTimeout(r, 50));
      }
    };

    const makeExactFrameMsg = (targetFrameBytes: number, prefix: string, suffix: string) => {
      const pad = targetFrameBytes - 12 - Buffer.byteLength(prefix + suffix, 'utf8');
      expect(pad).toBeGreaterThan(0);
      const msg = prefix + 'a'.repeat(pad) + suffix;
      expect(Buffer.byteLength(pasteFrame(msg, true), 'utf8')).toBe(targetFrameBytes);
      return msg;
    };

    try {
      const s = mgr.spawn({ taskId: 't-paste', projectId: 'p-paste', agent: 'fake', cwd: os.tmpdir(), prompt: '' });
      await waitFor(() => mgr.list().find(x => x.id === s.id)?.status === 'idle');

      // Test exact N*4096 + 1 boundaries where unchunked ConPTY tears `\x1b[201~` into literal `~`.
      const cases = [
        makeExactFrameMsg(4097, '评审结论：FAIL\n' + '中'.repeat(1300), '\n- 评审结束：`shoal done c98383bd`'),
        makeExactFrameMsg(8193, '第2轮复核\n' + '文'.repeat(2650), '\n- 结束：`shoal done 8193`'),
        makeExactFrameMsg(20481, '20KB 边界\n' + '测'.repeat(4000), '\n- 结束：`shoal done 20481`'),
        makeExactFrameMsg(65537, '64KB 边界\n' + '验'.repeat(6000), '\n- 结束：`shoal done 65537`'),
      ];
      for (let i = 0; i < cases.length; i++) {
        expect(mgr.enqueue(s.id, cases[i], { system: true })).toBe(true);
        await waitFor(() => submitted.length >= i + 1);
        expect(submitted[i]).toBe(cases[i]);
        await waitFor(() => mgr.list().find(x => x.id === s.id)?.status === 'needs_you');
      }

      // Verify CODEX_NEWLINE straddling byte 4094/4095 arrives through real Windows ConPTY without leaking `[74;36;10`.
      const codexProbe = `
process.stdin.setRawMode(true);
process.stdin.resume();
let buf = '';
process.stdout.write('READY\\n');
process.stdin.on('data', chunk => {
  buf += chunk.toString('utf8');
  if (buf.includes('\\x04')) {
    const body = buf.slice(0, buf.indexOf('\\x04'));
    process.stdout.write('DONE ' + JSON.stringify({ hasLeak: body.includes('74;36;10'), tail: body.slice(-24) }) + '\\n');
    process.exit(0);
  }
});`;
      const rawProc = pty.spawn(process.execPath, ['-e', codexProbe], { cols: 120, rows: 36, cwd: os.tmpdir() });
      try {
        let probeOut = '';
        const codexPayload = pasteFrame('x'.repeat(4088) + '\nEND', true, CODEX_NEWLINE);
        const codexChunks = splitConptyChunks(codexPayload);
        const result = await new Promise<{ hasLeak: boolean; tail: string }>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('timed out waiting for CODEX_NEWLINE ConPTY probe')), 8000);
          rawProc.onData(d => {
            probeOut += d;
            if (probeOut.includes('READY') && !(rawProc as unknown as { _sent?: boolean })._sent) {
              (rawProc as unknown as { _sent?: boolean })._sent = true;
              (async () => {
                for (let idx = 0; idx < codexChunks.length; idx++) {
                  rawProc.write(codexChunks[idx]);
                  if (idx + 1 < codexChunks.length) {
                    const gap = codexChunks[idx + 1] === '\x1b[201~' ? CONPTY_PASTE_END_GAP_MS : CONPTY_WRITE_GAP_MS;
                    await new Promise(r => setTimeout(r, gap));
                  }
                }
                await new Promise(r => setTimeout(r, 150));
                rawProc.write('\r');
                await new Promise(r => setTimeout(r, 100));
                rawProc.write('\x04');
              })();
            }
            const m = /DONE (\{.*\})/.exec(probeOut);
            if (m) {
              clearTimeout(timer);
              resolve(JSON.parse(m[1]));
            }
          });
        });
        expect(result.hasLeak).toBe(false);
        expect(result.tail).toContain('\nEND\x1b[201~\r');
      } finally {
        try { closeDeadConpty(rawProc); } catch { /* ignore */ }
      }
    } finally {
      await mgr.killAll();
      await new Promise<void>(r => hookSrv.close(() => r()));
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
    }
  }, 45_000);
});

describe('Esc-armed PTY turn interruption fallback (when CLI omits Stop hook)', () => {
  it('classifies bare Esc inputs and detects CLI interruption banners without false positives', () => {
    expect(isBareEscInput('\x1b')).toBe(true);
    expect(isBareEscInput('\x1b\x1b')).toBe(true);
    for (const seq of ['', '\x1b[A', '\x1b[I', '\x1b[200~hi\x1b[201~', '\x1bv', 'a']) {
      expect(isBareEscInput(seq)).toBe(false);
    }

    // Real agy inline banner (normal width, narrow word-wrap, mid-word hard-wrap, and └ variant).
    expect(detectPtyTurnInterrupted(
      'agy',
      '\x1b[K\x1b[38;2;126;134;173m\r\n  ⎿  Interrupted · What should Antigravity CLI do instead?\x1b[K\r\n──────────\r\n>\r\n',
    )).toBe('confirmed');
    expect(detectPtyTurnInterrupted(
      'agy',
      '  ⎿  Interrupted · What should Antigravity CLI\r\n  do instead?\r\n>',
    )).toBe('confirmed');
    expect(detectPtyTurnInterrupted(
      'agy',
      '  ⎿  Interrupted · What should Antigrav\r\nity CLI do instead?\r\n>',
    )).toBe('confirmed');
    expect(detectPtyTurnInterrupted(
      'agy',
      '  └ Interrupted · What should Antigravity CLI do instead?\r\n>',
    )).toBe('confirmed');
    // Standalone quoted banner without an idle prompt line (`>` / `❯` / `›`) after it MUST NOT confirm!
    expect(detectPtyTurnInterrupted(
      'agy',
      'Example follows:\r\n  ⎿  Interrupted · What should Antigravity CLI do instead?\r\n',
    )).toBe('none');
    expect(detectPtyTurnInterrupted(
      'agy',
      'Example follows:\r\n  ⎿  Interrupted · What should Antigravity CLI do instead?\r\n  > indented markdown blockquote\r\n',
    )).toBe('none');
    // Unterminated trailing line MUST NOT confirm prematurely (protects split-chunk prose!).
    expect(detectPtyTurnInterrupted(
      'agy',
      '\r\n  ⎿  Interrupted · What should Antigravity CLI do instead?',
    )).toBe('none');
    expect(detectPtyTurnInterrupted(
      'agy',
      '\r\n  ⎿  Interrupted · What should Antigravity CLI do instead? is a status example.\r\n',
    )).toBe('none');
    // Spinner appearing BEFORE the interruption banner must not block confirmation.
    expect(detectPtyTurnInterrupted(
      'agy',
      '⠋ Thinking (esc to cancel)\r\n  ⎿  Interrupted · What should Antigravity CLI do instead?\r\n>',
    )).toBe('confirmed');

    // Prose or Markdown tables quoting the exact phrase must NEVER match!
    expect(detectPtyTurnInterrupted(
      'agy',
      '  明确的中断提示（如 agy 的 Interrupted · What should Antigravity CLI do instead?）\r\n',
    )).toBe('none');
    expect(detectPtyTurnInterrupted(
      'agy',
      '  4. 中断提示 │ ⎿ Interrupted · What should Antigravity CLI do instead? │ LiveTail\r\n',
    )).toBe('none');

    // Real Claude and Codex banners (including NBSP, CSI cursor-positioning, and wrapped Codex suffix).
    expect(detectPtyTurnInterrupted(
      'claude',
      '\x1b[37;3HRan 1 shell command\x1b[K\r\n  ⎿ \u00a0Interrupted · What should Claude do instead?\x1b[48;2;55;55;55m\x1b[5;1H❯ ',
    )).toBe('confirmed');
    expect(detectPtyTurnInterrupted(
      'codex',
      '\x1b[27;1H■\x1b[1CConversation interrupted - use /feedback\x1b[1Cif\x1b[1Csomething\x1b[1Cwent\x1b[1Cwrong\x1b[36;1H› ',
    )).toBe('confirmed');
    expect(detectPtyTurnInterrupted(
      'codex',
      '■ Conversation interrupted - use /feedback if something went\r\nwrong\r\n› ',
    )).toBe('confirmed');

    // Fullscreen historical redraws followed by active spinner (`· Thinking...`, `* Thinking...`, `✻`, OSC title containing "interrupted", `esc to interrupt`) must be rejected!
    expect(detectPtyTurnInterrupted(
      'claude',
      '  ⎿ \u00a0Interrupted · What should Claude do instead?\x1b[42;1H✻\r✶\x1b]0;◑ Claude Code\x07',
    )).toBe('active-after');
    expect(detectPtyTurnInterrupted(
      'claude',
      '\x1b[38;1H  ⎿ \u00a0Interrupted · What should Claude do instead?\r\n\x1b]0;◑ Investigating interrupted tasks\x07\x1b[5;1H❯ ',
    )).toBe('active-after');
    expect(detectPtyTurnInterrupted(
      'claude',
      '\x1b[38;1H  ⎿ \u00a0Interrupted · What should Claude do instead?\x1b[42;1H· Thinking...',
    )).toBe('active-after');
    expect(detectPtyTurnInterrupted(
      'claude',
      '\x1b[38;1H  ⎿ \u00a0Interrupted · What should Claude do instead?\x1b[42;1H* Thinking...',
    )).toBe('active-after');
    expect(detectPtyTurnInterrupted(
      'codex',
      '\x1b[27;1H■ Conversation interrupted - use /feedback if something went wrong\x1b[40;1H• Working (12s • esc to interrupt)',
    )).toBe('active-after');
    expect(hasActiveTurnOutput('claude', '\x1b[42;1H✻\x1b[m')).toBe(true);
    expect(hasActiveTurnOutput('claude', '\x1b[42;1H· Thinking…')).toBe(true);
    expect(hasActiveTurnOutput('claude', '\x1b[42;1H* Thinking...')).toBe(true);
    expect(hasActiveTurnOutput('claude', '* normal markdown bullet')).toBe(false);
    expect(hasActiveTurnOutput('claude', '\x1b]0;◑ Claude Code\x07')).toBe(true);
    expect(hasActiveTurnOutput('codex', '⠋ Thinking…')).toBe(true);
    expect(hasActiveTurnOutput('agy', '● [15:35:44] wrangler dev running')).toBe(false);
    expect(stripAnsiForLineMatch('a\x1b[10;1Hb\x1b[1Cc')).toBe('a\nb c');
  });

  it('settles working agy session to needs_you on Esc + PTY Interrupted banner, ignores late mid-turn PreInvocation, guards split prose & drafts, and unblocks queue', async () => {
    vi.useFakeTimers();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-esc-agy-'));
    const writes = vi.fn<(data: string) => void>();
    let dataCb!: (d: string) => void;
    vi.spyOn(pty, 'spawn').mockImplementation((() => ({
      pid: 9101,
      write: writes,
      onData(cb: (d: string) => void) { dataCb = cb; return { dispose() {} }; },
      onExit() { return { dispose() {} }; },
      kill() {},
    })) as unknown as typeof pty.spawn);
    const mgr = new SessionManager({ port: 47899, token: 't', stateDir: tmp });
    try {
      const ws = [tmp, path.join(tmp, 'agy-hooks')];
      const s = mgr.spawn({ taskId: 't1', projectId: 'p1', agent: 'agy', cwd: tmp, prompt: '' });
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'PreInvocation', at: Date.now(), payload: { conversationId: 'conv-esc-1', invocationNum: 0, workspacePaths: ws } });
      expect(mgr.list().find(x => x.id === s.id)?.status).toBe('working');

      // 1. Prose mentioning the exact phrase WITHOUT prior Esc never falsely stops the turn.
      dataCb('\r\n  说明：agy 中断会显示 Interrupted · What should Antigravity CLI do instead?\r\n');
      expect(mgr.list().find(x => x.id === s.id)?.status).toBe('working');

      // 2. Split-chunk prose AND standalone quoted banner without idle prompt AFTER Esc MUST NOT trigger!
      mgr.input(s.id, '\x1b');
      dataCb('\r\n  ⎿  Interrupted · What should Antigravity CLI do instead?');
      expect(mgr.list().find(x => x.id === s.id)?.status).toBe('working');
      dataCb(' is a status example.\r\n');
      expect(mgr.list().find(x => x.id === s.id)?.status).toBe('working');
      dataCb('Example follows:\r\n  ⎿  Interrupted · What should Antigravity CLI do instead?\r\n');
      expect(mgr.list().find(x => x.id === s.id)?.status).toBe('working');

      // 3. Real Esc interrupt with pre-queued message + empty-prompt Enter + racing late mid-turn PreInvocation(invocationNum: 1) AFTER PTY banner:
      //    empty-prompt Enter MUST NOT disarm stale-hook protection; status stays needs_you and pre-queued message delivers cleanly!
      mgr.enqueue(s.id, 'Esc 前排队的后续消息');
      mgr.input(s.id, '\x1b');
      dataCb('\r\n\x1b[38;2;126;134;173m  ⎿  Interrupted · What should ');
      mgr.input(s.id, '\x1b');
      dataCb('Antigravity CLI do instead?\x1b[K\r\n────────────────────\r\n>\r\n');

      // User presses Enter on empty prompt, then late in-flight PreInvocation(invocationNum: 1) arrives 100ms later -> MUST NOT revert to working!
      mgr.input(s.id, '\r');
      await vi.advanceTimersByTimeAsync(100);
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'PreInvocation', at: Date.now(), payload: { conversationId: 'conv-esc-1', invocationNum: 1, workspacePaths: ws } });
      const after = mgr.list().find(x => x.id === s.id)!;
      expect(after.status).toBe('needs_you');
      expect(after.turnError).toMatchObject({ kind: 'interrupted', message: '已手动中断当前任务' });

      // Pre-Esc queued message flushes after TYPING_QUIET_MS (5s) + settle.
      writes.mockClear();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(writes.mock.calls.map(c => c[0]).join('')).toContain('Esc 前排队的后续消息');
      expect(mgr.list().find(x => x.id === s.id)?.queued ?? 0).toBe(0);

      // 4. Genuine new turn (invocationNum: 0) resumes working, and Esc with an unsent terminal draft MUST preserve hasTerminalDraft so queued text never collides!
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'PreInvocation', at: Date.now(), payload: { conversationId: 'conv-esc-1', invocationNum: 0, workspacePaths: ws } });
      expect(mgr.list().find(x => x.id === s.id)?.status).toBe('working');
      expect(mgr.list().find(x => x.id === s.id)?.turnError).toBeUndefined();

      mgr.input(s.id, 'unsent draft');
      mgr.enqueue(s.id, 'queued follow-up');
      writes.mockClear();
      mgr.input(s.id, '\x1b');
      dataCb('\r\n  ⎿  Interrupted · What should Antigravity CLI do instead?\r\n> unsent draft\r\n');
      const withDraft = mgr.list().find(x => x.id === s.id)!;
      expect(withDraft.status).toBe('needs_you');
      expect(withDraft.hasTerminalDraft).toBe(true);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(writes.mock.calls.map(c => c[0]).join('')).not.toContain('queued follow-up');
      expect(mgr.list().find(x => x.id === s.id)?.queued).toBe(1);
    } finally {
      const closing = mgr.killAll();
      await vi.advanceTimersByTimeAsync(10_000);
      await closing;
      vi.useRealTimers();
      vi.restoreAllMocks();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('debounces alternate-screen Claude/Codex redraws (including 300ms delayed esc-to-interrupt) and settles genuine Esc interrupts', async () => {
    vi.useFakeTimers();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-esc-alt-'));
    const writes = vi.fn<(data: string) => void>();
    const dataCbs = new Map<string, (d: string) => void>();
    let seq = 0;
    vi.spyOn(pty, 'spawn').mockImplementation((() => {
      const key = `p${++seq}`;
      return {
        pid: 9100 + seq,
        write: writes,
        onData(cb: (d: string) => void) { dataCbs.set(key, cb); return { dispose() {} }; },
        onExit() { return { dispose() {} }; },
        kill() {},
      };
    }) as unknown as typeof pty.spawn);
    const mgr = new SessionManager({ port: 47899, token: 't', stateDir: tmp });
    try {
      const s = mgr.spawn({ taskId: 't2', projectId: 'p1', agent: 'claude', cwd: tmp, prompt: '' });
      const claudeData = dataCbs.get('p1')!;
      mgr.hook({ sessionId: s.id, agent: 'claude', event: 'UserPromptSubmit', at: Date.now(), payload: { session_id: 'cl-1' } });
      claudeData('\x1b[?1049h'); // fullscreen alternate screen

      // Overlay-close Esc repaints Turn 1's old Interrupted line + idle prompt, followed 300ms later by Turn 2's live spinner -> MUST stay working!
      mgr.input(s.id, '\x1b');
      claudeData('\x1b[38;1H  ⎿ \u00a0Interrupted · What should Claude do instead?\x1b[K\x1b[40;1H❯ ');
      await vi.advanceTimersByTimeAsync(300);
      claudeData('\x1b[42;1H· Thinking…\x1b[m');
      await vi.advanceTimersByTimeAsync(1000);
      expect(mgr.list().find(x => x.id === s.id)?.status).toBe('working');
      expect(mgr.list().find(x => x.id === s.id)?.turnError).toBeUndefined();

      // Same-chunk redraw containing an OSC spinner title whose own text includes "interrupted" -> MUST stay working!
      mgr.input(s.id, '\x1b');
      claudeData('\x1b[38;1H  ⎿ \u00a0Interrupted · What should Claude do instead?\r\n\x1b]0;◑ Investigating interrupted tasks\x07\x1b[40;1H❯ ');
      await vi.advanceTimersByTimeAsync(1000);
      expect(mgr.list().find(x => x.id === s.id)?.status).toBe('working');

      // Genuine Claude Esc interrupt: prints Interrupted + idle prompt, zero spinner ticks -> settles after 750ms!
      mgr.input(s.id, '\x1b');
      claudeData('\x1b[38;1H  ⎿ \u00a0Interrupted · What should Claude do instead?\x1b[K\x1b[40;1H❯ ');
      await vi.advanceTimersByTimeAsync(800);
      const settled = mgr.list().find(x => x.id === s.id)!;
      expect(settled.status).toBe('needs_you');
      expect(settled.turnError).toMatchObject({ kind: 'interrupted', message: '已手动中断当前任务' });

      // Codex fullscreen: overlay redraw followed 300ms later by `esc to interrupt` MUST stay working; genuine interrupt settles!
      const cx = mgr.spawn({ taskId: 't3', projectId: 'p1', agent: 'codex', cwd: tmp, prompt: '' });
      const codexData = dataCbs.get('p2')!;
      mgr.hook({ sessionId: cx.id, agent: 'codex', event: 'UserPromptSubmit', at: Date.now(), payload: { session_id: 'cx-1' } });
      codexData('\x1b[?1049h');
      mgr.input(cx.id, '\x1b');
      codexData('\x1b[27;1H■\x1b[1CConversation interrupted - use /feedback if something went wrong\x1b[36;1H› ');
      await vi.advanceTimersByTimeAsync(300);
      codexData('\x1b[40;1H• Working (12s • esc to interrupt)');
      await vi.advanceTimersByTimeAsync(1000);
      expect(mgr.list().find(x => x.id === cx.id)?.status).toBe('working');

      mgr.input(cx.id, '\x1b');
      codexData('\x1b[27;1H■\x1b[1CConversation interrupted - use /feedback if something went wrong\x1b[36;1H› ');
      await vi.advanceTimersByTimeAsync(800);
      expect(mgr.list().find(x => x.id === cx.id)?.status).toBe('needs_you');
      expect(mgr.list().find(x => x.id === cx.id)?.turnError).toMatchObject({ kind: 'interrupted', message: '已手动中断当前任务' });
    } finally {
      const closing = mgr.killAll();
      await vi.advanceTimersByTimeAsync(15_000);
      await closing;
      vi.useRealTimers();
      vi.restoreAllMocks();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Claude async image-probe paste gate & post-Enter stuck recovery', () => {
  it('detects image-extension lines that trigger Claude Code async paste probes and classifies Claude screens', () => {
    expect(claudeTextTriggersImageProbe('### `git status --short`\n M art/hd2d/hero_ji/layered/gear_body.png\n M scripts/foo.gd')).toBe(true);
    expect(claudeTextTriggersImageProbe('看下这两张图\nC:\\Users\\Administrator\\AppData\\Local\\Temp\\a.png C:\\Users\\Administrator\\AppData\\Local\\Temp\\b.jpg')).toBe(true);
    expect(claudeTextTriggersImageProbe('"/tmp/preview.webp"')).toBe(true);
    expect(claudeTextTriggersImageProbe('[对照图](file:///G:/H5-game/Godot/xia-kan/a.png)\n普通正文结束')).toBe(false);
    expect(claudeTextTriggersImageProbe('普通文本不包含图片扩展名结尾')).toBe(false);

    const screenPasting = [
      '  Pasting… in historical answer must be ignored',
      '✻ Cooked for 53s · done 20:25',
      '',
      '❯\u00a0 ',
      '',
      '   G:\\H5-game\\Godot\\xia-kan   main',
      '   5h ━━━━ 35% ↻2h14m',
      '   Opus 5.5 (high) · 12h50m',
      '  Pasting…',
    ];
    expect(inspectClaudePasteScreen(screenPasting)).toEqual({
      promptRow: 3,
      menu: false,
      pasting: true,
      busy: false,
      promptText: '',
    });

    const screenLanded = [
      '✻ Cooked for 53s · done 20:25',
      '',
      '❯\u00a0[Pasted text #17 +65 lines] ',
      '',
      '   G:\\H5-game\\Godot\\xia-kan   main',
      '  paste again to expand',
    ];
    expect(inspectClaudePasteScreen(screenLanded)).toEqual({
      promptRow: 2,
      menu: false,
      pasting: false,
      busy: false,
      promptText: '[Pasted text #17 +65 lines]',
    });

    const screenBusy = [
      '* Symbioting… (running UserPromptSubmit hook · 0s)',
      '❯\u00a0 ',
      '  ⏵⏵ bypass permissions on · esc to interrupt',
    ];
    expect(inspectClaudePasteScreen(screenBusy)).toEqual({
      promptRow: 1,
      menu: false,
      pasting: false,
      busy: true,
      promptText: '',
    });

    // Menu MUST stop upward scan and never match stale `❯ [Image #4]` above it.
    const screenMenuBelowOldPrompt = [
      '❯ [Image #4]',
      'Choose an option:',
      '❯ 1. Allow once',
      '  2. Deny',
    ];
    expect(inspectClaudePasteScreen(screenMenuBelowOldPrompt)).toEqual({
      promptRow: -1,
      menu: true,
      pasting: false,
      busy: false,
      promptText: null,
    });

    // Menu with cursor on the LAST numbered item (no footer hint) MUST still be detected as a menu.
    const screenMenuLastOption = [
      '❯ [Image #4]',
      'Do you want to proceed?',
      '  1. Yes',
      '  2. Yes, allow reading from foo/',
      '❯ 3. No',
    ];
    expect(inspectClaudePasteScreen(screenMenuLastOption)).toEqual({
      promptRow: -1,
      menu: true,
      pasting: false,
      busy: false,
      promptText: null,
    });

    // Genuine numbered draft inside composer must NOT be misclassified as an interactive menu.
    const screenNumberedDraft = [
      '────────────────────────',
      '❯ 1. art/hero.png',
      '────────────────────────',
      '  ⏵⏵ bypass permissions on',
    ];
    expect(inspectClaudePasteScreen(screenNumberedDraft)).toEqual({
      promptRow: 1,
      menu: false,
      pasting: false,
      busy: false,
      promptText: '1. art/hero.png',
    });

    // Genuine multi-line numbered draft inside composer rules must NOT be misclassified as an interactive menu.
    const screenMultiLineNumberedDraft = [
      '────────────────────────',
      '❯ 1. art/hero.png',
      '  2. file.txt',
      '────────────────────────',
      '  ⏵⏵ bypass permissions on',
    ];
    expect(inspectClaudePasteScreen(screenMultiLineNumberedDraft)).toEqual({
      promptRow: 1,
      menu: false,
      pasting: false,
      busy: false,
      promptText: '1. art/hero.png',
    });

    const sixtySixLines = Array.from({ length: 66 }, (_, i) => `line ${i + 1}`).join('\n');
    expect(claudePromptMatchesDelivery('[Pasted text #17 +65 lines]', sixtySixLines)).toBe(true);
    expect(claudePromptMatchesDelivery('[Pasted text #17 +65 lines]', '单行短消息')).toBe(false);
    expect(claudePromptMatchesDelivery('[Image #4]', '普通文本没有图片')).toBe(false);
    expect(claudePromptMatchesDelivery('[Image #1] 看看问题', '看看问题\nC:\\a.png')).toBe(true);
    expect(claudePromptMatchesDelivery('1. art/hero.png', '1. art/hero.png')).toBe(true);
    expect(claudePromptMatchesDelivery('unrelated user text', '委派任务交付了结果')).toBe(false);
    expect(claudePromptMatchesDelivery('', 'anything')).toBe(false);
  });

  it('holds Claude Enter across async Pasting… and >150 KiB of statusline updates, then submits once Ink replaces Pasting…', async () => {
    vi.useFakeTimers();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-claude-pasting-'));
    const writes: string[] = [];
    let dataCb: (d: string) => void = () => {};
    let exitCb: (e: { exitCode: number }) => void = () => {};
    vi.spyOn(pty, 'spawn').mockImplementation((() => ({
      pid: 9201, cols: 111, rows: 44, process: 'claude', handleFlowControl: false,
      onData: (cb: (d: string) => void) => { dataCb = cb; return { dispose() {} }; },
      onExit: (cb: (e: { exitCode: number }) => void) => { exitCb = cb; return { dispose() {} }; },
      write: (d: string) => { writes.push(d); },
      resize() {}, kill() { exitCb({ exitCode: 0 }); },
      pause() {}, resume() {}, clear() {},
    })) as typeof pty.spawn);

    const mgr = new SessionManager({ port: 47899, token: 't', stateDir: tmp, conptyChunking: false });
    try {
      const s = mgr.spawn({ taskId: 'tc1', projectId: 'p1', agent: 'claude', cwd: tmp, prompt: 'init', cols: 111, rows: 44 });
      dataCb('\x1b[?1049h\x1b[?2004h\x1b[36;1H✻ Cooked for 53s · done 20:25\x1b[39;1H❯\u00a0 \x1b[41;4HG:\\repo main\x1b[42;4H5h 35% ↻2h14m\x1b[43;4HOpus 5.5\x1b[44;3H⏵⏵ bypass permissions on');
      mgr.hook({ sessionId: s.id, agent: 'claude', event: 'SessionStart', at: Date.now(), payload: { session_id: 'cl-p1', source: 'startup' } });
      mgr.hook({ sessionId: s.id, agent: 'claude', event: 'UserPromptSubmit', at: Date.now(), payload: { session_id: 'cl-p1' } });
      mgr.hook({ sessionId: s.id, agent: 'claude', event: 'Stop', at: Date.now(), payload: { session_id: 'cl-p1' } });
      await vi.advanceTimersByTimeAsync(2000);

      const reportWithPng = '委派任务交付了结果。\n### `git status --short`\n M art/hd2d/hero_ji/layered/gear_body.png\n M art/hd2d/hero_ji/layered/gear_hand.png';
      let delivered = false;
      expect(mgr.enqueue(s.id, reportWithPng, { system: true, onDelivered: () => { delivered = true; } })).toBe(true);
      expect(mgr.enqueue(s.id, 'second-queued-must-wait', { system: true })).toBe(true);

      await vi.advanceTimersByTimeAsync(260);
      expect(writes).toHaveLength(1);
      expect(writes[0]).toContain('\x1b[200~');
      expect(writes[0]).toContain('\x1b[201~');

      // 20ms after paste end, Claude enters async image/clipboard probe and paints `Pasting…` on row 44.
      await vi.advanceTimersByTimeAsync(20);
      dataCb('\x1b[44;3HPasting…\x1b[K');

      // Flood >150 KiB of statusline-only diffs (row 42) to push `Pasting…` out of any 128 KiB tail window:
      // the incremental headless screen MUST still see `Pasting…` on row 44 and hold Enter!
      await vi.advanceTimersByTimeAsync(500);
      const statusFlood = '\x1b[42;4H5h 35% ↻2h13m '.repeat(8000);
      expect(statusFlood.length).toBeGreaterThan(150 * 1024);
      dataCb(statusFlood);
      await vi.advanceTimersByTimeAsync(900);
      expect(writes).toHaveLength(1);
      expect(delivered).toBe(false);

      // Async probes finish: Ink paints `[Pasted text #17 +3 lines]` on row 39 and diffs row 44 `Pasting…` -> `paste again to expand`.
      dataCb('\x1b[39;3H[Pasted text #17 +3 lines]\x1b[44;3Hp\x1b[3Ce again to expand');

      await vi.advanceTimersByTimeAsync(400);
      expect(writes).toHaveLength(2);
      expect(writes[1]).toBe('\r');
      expect(delivered).toBe(true);

      const hk = mgr.hook({ sessionId: s.id, agent: 'claude', event: 'UserPromptSubmit', at: Date.now(), payload: { session_id: 'cl-p1' } });
      expect(hk).toEqual({ userTurn: false, systemInjected: true });
      await vi.advanceTimersByTimeAsync(3000);
      expect(writes).toHaveLength(2);
    } finally {
      const closing = mgr.killAll();
      await vi.advanceTimersByTimeAsync(15_000);
      await closing;
      vi.useRealTimers();
      vi.restoreAllMocks();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('aborts pending first Enter on UserPromptSubmit, AskUserQuestion, Ctrl+C, and 30s Pasting… timeout (deliver & interactiveInput)', async () => {
    vi.useFakeTimers();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-claude-guards-'));
    const writes: string[] = [];
    let dataCb: (d: string) => void = () => {};
    let exitCb: (e: { exitCode: number }) => void = () => {};
    vi.spyOn(pty, 'spawn').mockImplementation((() => ({
      pid: 9202, cols: 111, rows: 44, process: 'claude', handleFlowControl: false,
      onData: (cb: (d: string) => void) => { dataCb = cb; return { dispose() {} }; },
      onExit: (cb: (e: { exitCode: number }) => void) => { exitCb = cb; return { dispose() {} }; },
      write: (d: string) => { writes.push(d); },
      resize() {}, kill() { exitCb({ exitCode: 0 }); },
      pause() {}, resume() {}, clear() {},
    })) as typeof pty.spawn);

    const mgr = new SessionManager({ port: 47899, token: 't', stateDir: tmp, conptyChunking: false });
    try {
      const s = mgr.spawn({ taskId: 'tc2', projectId: 'p1', agent: 'claude', cwd: tmp, prompt: '', cols: 111, rows: 44 });
      dataCb('\x1b[?1049h\x1b[?2004h\x1b[39;1H❯\u00a0 \x1b[44;3H⏵⏵ bypass permissions on');
      mgr.hook({ sessionId: s.id, agent: 'claude', event: 'Stop', at: Date.now(), payload: { session_id: 'cl-p2' } });
      await vi.advanceTimersByTimeAsync(2000);

      // 1. UserPromptSubmit + AskUserQuestion during pending first Enter MUST cancel Enter and never select menu!
      mgr.enqueue(s.id, 'M art/hero.png', { system: true });
      await vi.advanceTimersByTimeAsync(260);
      dataCb('\x1b[44;3HPasting…\x1b[K');
      await vi.advanceTimersByTimeAsync(350);
      expect(writes).toHaveLength(1);
      mgr.hook({ sessionId: s.id, agent: 'claude', event: 'UserPromptSubmit', at: Date.now(), payload: { session_id: 'cl-p2' } });
      mgr.hook({ sessionId: s.id, agent: 'claude', event: 'PermissionRequest', at: Date.now(), payload: { session_id: 'cl-p2', tool_name: 'AskUserQuestion' } });
      dataCb('\x1b[39;1H❯ 1. Option A\x1b[40;1H  2. Option B\x1b[44;3HEnter to select\x1b[K');
      await vi.advanceTimersByTimeAsync(1500);
      expect(writes).toHaveLength(1); // NO stray Enter!

      // Reset to idle
      mgr.hook({ sessionId: s.id, agent: 'claude', event: 'Stop', at: Date.now(), payload: { session_id: 'cl-p2' } });
      dataCb('\x1b[2J\x1b[39;1H❯\u00a0 \x1b[44;3H⏵⏵ bypass permissions on');
      await vi.advanceTimersByTimeAsync(2000);

      // 2. Ctrl+C cancels async paste wait without leaving stale hasTerminalDraft.
      writes.length = 0;
      mgr.enqueue(s.id, 'M art/hero.png', { system: true });
      await vi.advanceTimersByTimeAsync(260);
      dataCb('\x1b[44;3HPasting…\x1b[K');
      await vi.advanceTimersByTimeAsync(400);
      mgr.input(s.id, '\x03');
      await vi.advanceTimersByTimeAsync(1000);
      expect(writes).toEqual([writes[0], '\x03']);
      expect(mgr.list().find(x => x.id === s.id)?.hasTerminalDraft).toBeUndefined();

      // 3. 30s Pasting… timeout in deliver() MUST abort without writing `\r` or calling onDelivered!
      await vi.advanceTimersByTimeAsync(6000);
      writes.length = 0;
      let delivered = false;
      mgr.enqueue(s.id, 'M art/stuck.png', { system: true, onDelivered: () => { delivered = true; } });
      await vi.advanceTimersByTimeAsync(260);
      dataCb('\x1b[44;3HPasting…\x1b[K');
      await vi.advanceTimersByTimeAsync(32_000);
      expect(writes).toHaveLength(1); // paste only, NO Enter!
      expect(delivered).toBe(false);
      expect(mgr.list().find(x => x.id === s.id)?.hasTerminalDraft).toBe(true);

      // 4. 30s Pasting… timeout in interactiveInput() MUST abort with `aborted` without writing `\r` or `{ ok: true }`!
      mgr.input(s.id, '\x03');
      dataCb('\x1b[2J\x1b[39;1H❯\u00a0 \x1b[44;3H⏵⏵ bypass permissions on');
      writes.length = 0;
      let interactiveRes: unknown = null;
      expect(mgr.interactiveInput(s.id, { text: 'C:\\tmp\\stuck.png', submit: true }, r => { interactiveRes = r; })).toBe(true);
      dataCb('\x1b[44;3HPasting…\x1b[K');
      await vi.advanceTimersByTimeAsync(32_000);
      expect(writes).toHaveLength(1); // paste only, NO Enter!
      expect(interactiveRes).toEqual({ ok: false, reason: 'aborted' });
    } finally {
      const closing = mgr.killAll();
      await vi.advanceTimersByTimeAsync(15_000);
      await closing;
      vi.useRealTimers();
      vi.restoreAllMocks();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('retries Enter once safely, cancels on clearInput, guards numbered drafts, rolls back systemInjected on failure, and omits draft text from logs', async () => {
    vi.useFakeTimers();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-claude-retry-'));
    const writes: string[] = [];
    let dataCb: (d: string) => void = () => {};
    let exitCb: (e: { exitCode: number }) => void = () => {};
    vi.spyOn(pty, 'spawn').mockImplementation((() => ({
      pid: 9203, cols: 111, rows: 44, process: 'claude', handleFlowControl: false,
      onData: (cb: (d: string) => void) => { dataCb = cb; return { dispose() {} }; },
      onExit: (cb: (e: { exitCode: number }) => void) => { exitCb = cb; return { dispose() {} }; },
      write: (d: string) => { writes.push(d); },
      resize() {}, kill() { exitCb({ exitCode: 0 }); },
      pause() {}, resume() {}, clear() {},
    })) as typeof pty.spawn);

    const mgr = new SessionManager({ port: 47899, token: 't', stateDir: tmp, conptyChunking: false });
    try {
      const s = mgr.spawn({ taskId: 'tc3', projectId: 'p1', agent: 'claude', cwd: tmp, prompt: '', cols: 111, rows: 44 });
      dataCb('\x1b[?1049h\x1b[?2004h\x1b[39;1H❯\u00a0 \x1b[44;3H⏵⏵ bypass permissions on');
      mgr.hook({ sessionId: s.id, agent: 'claude', event: 'Stop', at: Date.now(), payload: { session_id: 'cl-p3' } });
      await vi.advanceTimersByTimeAsync(2000);

      // Case 1: First Enter swallowed on a 21-line delivery -> single retry Enter fires & succeeds.
      const msg21 = Array.from({ length: 21 }, (_, i) => `委派结果第 ${i + 1} 行`).join('\n');
      mgr.enqueue(s.id, msg21, { system: true });
      await vi.advanceTimersByTimeAsync(260);
      dataCb('\x1b[39;3H[Pasted text #18 +20 lines]\x1b[44;3Hpaste again to expand');
      await vi.advanceTimersByTimeAsync(400);
      expect(writes).toHaveLength(2); // paste + first \r

      await vi.advanceTimersByTimeAsync(2100);
      expect(writes).toHaveLength(3);
      expect(writes[2]).toBe('\r');

      const hk1 = mgr.hook({ sessionId: s.id, agent: 'claude', event: 'UserPromptSubmit', at: Date.now(), payload: { session_id: 'cl-p3' } });
      expect(hk1).toEqual({ userTurn: false, systemInjected: true });
      mgr.hook({ sessionId: s.id, agent: 'claude', event: 'Stop', at: Date.now(), payload: { session_id: 'cl-p3' } });
      const manual = mgr.hook({ sessionId: s.id, agent: 'claude', event: 'UserPromptSubmit', at: Date.now(), payload: { session_id: 'cl-p3' } });
      expect(manual).toEqual({ userTurn: true });
      mgr.hook({ sessionId: s.id, agent: 'claude', event: 'Stop', at: Date.now(), payload: { session_id: 'cl-p3' } });
      await vi.advanceTimersByTimeAsync(2200);

      // Case 2: clearInput('\x15') during post-Enter wait MUST cancel retry (no `paste -> \r -> Ctrl+U -> \r`) AND rollback systemInjected!
      writes.length = 0;
      let clearedRollback = false;
      const msg11 = Array.from({ length: 11 }, (_, i) => `待清空结果第 ${i + 1} 行`).join('\n');
      mgr.enqueue(s.id, msg11, { system: true, onDeliveryFailed: () => { clearedRollback = true; } });
      await vi.advanceTimersByTimeAsync(260);
      dataCb('\x1b[39;3H[Pasted text #19 +10 lines]\x1b[K\x1b[44;3H⏵⏵ bypass permissions on\x1b[K');
      await vi.advanceTimersByTimeAsync(400);
      expect(writes).toHaveLength(2);
      expect(mgr.clearInput(s.id, '\x15')).toBe(true);
      expect(clearedRollback).toBe(true);
      await vi.advanceTimersByTimeAsync(3000);
      expect(writes).toEqual([writes[0], '\r', '\x15']); // NO second Enter after Ctrl+U!
      // Next manual UserPromptSubmit MUST be a userTurn (not misattributed as systemInjected).
      expect(mgr.hook({ sessionId: s.id, agent: 'claude', event: 'UserPromptSubmit', at: Date.now(), payload: { session_id: 'cl-p3' } })).toEqual({ userTurn: true });
      mgr.hook({ sessionId: s.id, agent: 'claude', event: 'Stop', at: Date.now(), payload: { session_id: 'cl-p3' } });
      await vi.advanceTimersByTimeAsync(2200);

      // Case 2b: Backspace (\x7f) clearing a stuck `[Pasted text]` chip cancels retry AND rolls back systemInjected!
      writes.length = 0;
      let bsRollback = false;
      const msg12 = Array.from({ length: 12 }, (_, i) => `退格清空第 ${i + 1} 行`).join('\n');
      mgr.enqueue(s.id, msg12, { system: true, onDeliveryFailed: () => { bsRollback = true; } });
      await vi.advanceTimersByTimeAsync(260);
      dataCb('\x1b[39;3H[Pasted text #20 +11 lines]\x1b[K\x1b[44;3H⏵⏵ bypass permissions on\x1b[K');
      await vi.advanceTimersByTimeAsync(400);
      expect(writes).toHaveLength(2);
      mgr.input(s.id, '\x7f');
      expect(bsRollback).toBe(true);
      await vi.advanceTimersByTimeAsync(3000);
      expect(writes).toEqual([writes[0], '\r', '\x7f']);
      expect(mgr.hook({ sessionId: s.id, agent: 'claude', event: 'UserPromptSubmit', at: Date.now(), payload: { session_id: 'cl-p3' } })).toEqual({ userTurn: true });
      mgr.hook({ sessionId: s.id, agent: 'claude', event: 'Stop', at: Date.now(), payload: { session_id: 'cl-p3' } });
      await vi.advanceTimersByTimeAsync(2200);

      // Case 2c: Cursor motion (Ctrl+A) followed by clear (Ctrl+K) MUST still roll back systemInjected & onDeliveryFailed!
      writes.length = 0;
      let ctrlAKRollback = 0;
      const msg13 = Array.from({ length: 13 }, (_, i) => `光标移动清空第 ${i + 1} 行`).join('\n');
      mgr.enqueue(s.id, msg13, { system: true, onDeliveryFailed: () => { ctrlAKRollback++; } });
      await vi.advanceTimersByTimeAsync(260);
      dataCb('\x1b[39;3H[Pasted text #21 +12 lines]\x1b[K\x1b[44;3H⏵⏵ bypass permissions on\x1b[K');
      await vi.advanceTimersByTimeAsync(400);
      expect(writes).toHaveLength(2);
      mgr.input(s.id, '\x01'); // Ctrl+A pauses retry timer without discarding rollback
      expect(ctrlAKRollback).toBe(0);
      mgr.input(s.id, '\x0b'); // Ctrl+K rolls back!
      expect(ctrlAKRollback).toBe(1);
      await vi.advanceTimersByTimeAsync(3000);
      expect(writes).toEqual([writes[0], '\r', '\x01', '\x0b']);
      expect(mgr.hook({ sessionId: s.id, agent: 'claude', event: 'UserPromptSubmit', at: Date.now(), payload: { session_id: 'cl-p3' } })).toEqual({ userTurn: true });
      mgr.hook({ sessionId: s.id, agent: 'claude', event: 'Stop', at: Date.now(), payload: { session_id: 'cl-p3' } });
      await vi.advanceTimersByTimeAsync(2200);

      // Case 3: Genuine multi-line numbered draft `1. art/hero.png\n2. file.txt` where BOTH initial and retry Enter fail:
      // must NOT be misclassified as a menu, marks hasTerminalDraft=true blocking queued item, rolls back systemInjected & onDeliveryFailed!
      writes.length = 0;
      let failedRollback = false;
      mgr.enqueue(s.id, '1. art/hero.png\n2. file.txt', { system: true, onDeliveryFailed: () => { failedRollback = true; } });
      mgr.enqueue(s.id, '后继排队消息不得合并', { system: true });
      await vi.advanceTimersByTimeAsync(260);
      dataCb('\x1b[2J\x1b[38;1H────────────────────────\x1b[39;1H❯ 1. art/hero.png\x1b[40;1H  2. file.txt\x1b[41;1H────────────────────────\x1b[44;3H⏵⏵ bypass permissions on');
      await vi.advanceTimersByTimeAsync(500);
      expect(writes).toHaveLength(2); // paste + initial \r

      await vi.advanceTimersByTimeAsync(2100);
      expect(writes).toHaveLength(3); // single retry \r
      expect(writes[2]).toBe('\r');

      await vi.advanceTimersByTimeAsync(10_500);
      expect(writes).toHaveLength(3); // NO 3rd Enter!
      expect(failedRollback).toBe(true);
      const info = mgr.list().find(x => x.id === s.id)!;
      expect(info.hasTerminalDraft).toBe(true);
      expect(info.queued).toBe(1);

      // User clears stuck draft and submits a fresh manual prompt -> MUST be userTurn: true (no leaked systemInjected!).
      mgr.dropQueued(s.id);
      expect(mgr.clearInput(s.id, '\x15')).toBe(true);
      mgr.input(s.id, 'manual follow-up\r');
      expect(mgr.hook({ sessionId: s.id, agent: 'claude', event: 'UserPromptSubmit', at: Date.now(), payload: { session_id: 'cl-p3' } })).toEqual({ userTurn: true });
      mgr.hook({ sessionId: s.id, agent: 'claude', event: 'Stop', at: Date.now(), payload: { session_id: 'cl-p3' } });
      await vi.advanceTimersByTimeAsync(5200); // wait past TYPING_QUIET_MS (5000ms) after manual input

      // Case 4: Continuous 50ms statusline ticks while stuck draft stays on screen MUST keep queue lock alive,
      // cap echo-quiet wait, fire single retry Enter, and lock hasTerminalDraft without pasting the queued message!
      writes.length = 0;
      const msg14 = Array.from({ length: 14 }, (_, i) => `状态栏刷屏第 ${i + 1} 行`).join('\n');
      mgr.enqueue(s.id, msg14, { system: true });
      mgr.enqueue(s.id, '不得在8秒锁到期时混入', { system: true });
      await vi.advanceTimersByTimeAsync(260);
      dataCb('\x1b[2J\x1b[38;1H────────────────────────\x1b[39;1H❯ [Pasted text #22 +13 lines]\x1b[40;1H────────────────────────\x1b[44;3H⏵⏵ bypass permissions on');
      await vi.advanceTimersByTimeAsync(500);
      expect(writes).toHaveLength(2); // paste + initial \r
      // Pump 50ms statusline redraws for 14 seconds (well past 8s DELIVERY_INFLIGHT_MS).
      for (let tick = 0; tick < 280; tick++) {
        dataCb(`\x1b[44;3H⏵⏵ bypass permissions on · ${tick}\x1b[K`);
        await vi.advanceTimersByTimeAsync(50);
      }
      expect(writes).toHaveLength(3); // ONLY single retry \r, second queued message was NEVER pasted!
      expect(writes[2]).toBe('\r');
      expect(mgr.list().find(x => x.id === s.id)?.hasTerminalDraft).toBe(true);
      expect(mgr.list().find(x => x.id === s.id)?.queued).toBe(1);

      // Verify diagnostic events omit raw draft prompt text.
      const evLines = fs.readFileSync(path.join(tmp, 'events.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>);
      const retryOrStuck = evLines.filter(e => e.kind === 'inject-enter-retry' || e.kind === 'inject-stuck');
      expect(retryOrStuck.length).toBeGreaterThanOrEqual(2);
      for (const e of retryOrStuck) expect(e.prompt).toBeUndefined();
    } finally {
      const closing = mgr.killAll();
      await vi.advanceTimersByTimeAsync(15_000);
      await closing;
      vi.useRealTimers();
      vi.restoreAllMocks();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('holds Claude interactiveInput write-in Enter while Pasting… is active and submits once image lands', async () => {
    vi.useFakeTimers();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-claude-interactive-paste-'));
    const writes: string[] = [];
    let dataCb: (d: string) => void = () => {};
    let exitCb: (e: { exitCode: number }) => void = () => {};
    vi.spyOn(pty, 'spawn').mockImplementation((() => ({
      pid: 9204, cols: 111, rows: 44, process: 'claude', handleFlowControl: false,
      onData: (cb: (d: string) => void) => { dataCb = cb; return { dispose() {} }; },
      onExit: (cb: (e: { exitCode: number }) => void) => { exitCb = cb; return { dispose() {} }; },
      write: (d: string) => { writes.push(d); },
      resize() {}, kill() { exitCb({ exitCode: 0 }); },
      pause() {}, resume() {}, clear() {},
    })) as typeof pty.spawn);

    const mgr = new SessionManager({ port: 47899, token: 't', stateDir: tmp, conptyChunking: false });
    try {
      const s = mgr.spawn({ taskId: 'tc4', projectId: 'p1', agent: 'claude', cwd: tmp, prompt: '', cols: 111, rows: 44 });
      dataCb('\x1b[?1049h\x1b[?2004h\x1b[39;1H❯\u00a0 \x1b[44;3H⏵⏵ bypass permissions on');
      mgr.hook({ sessionId: s.id, agent: 'claude', event: 'Stop', at: Date.now(), payload: { session_id: 'cl-p4' } });

      let result: unknown = null;
      expect(mgr.interactiveInput(s.id, { text: 'C:\\tmp\\shot.png', submit: true }, r => { result = r; })).toBe(true);
      expect(writes).toHaveLength(1);
      dataCb('\x1b[44;3HPasting…\x1b[K');

      await vi.advanceTimersByTimeAsync(900);
      expect(writes).toHaveLength(1);
      expect(result).toBeNull();

      dataCb('\x1b[39;3H[Image #1]\x1b[44;3H⏵⏵ bypass permissions on\x1b[K');
      await vi.advanceTimersByTimeAsync(400);
      expect(writes).toHaveLength(2);
      expect(writes[1]).toBe('\r');
      expect(result).toEqual({ ok: true });

      // Timeout case: if Pasting… never clears past 30s, interactiveInput MUST NOT write Enter and must report aborted.
      writes.length = 0;
      let timedOutResult: unknown = null;
      expect(mgr.interactiveInput(s.id, { text: 'C:\\tmp\\stuck.png', submit: true }, r => { timedOutResult = r; })).toBe(true);
      expect(writes).toHaveLength(1);
      dataCb('\x1b[39;1H❯\u00a0 \x1b[K\x1b[44;3HPasting…\x1b[K');

      await vi.advanceTimersByTimeAsync(31_000);
      expect(writes).toHaveLength(1); // NO \r written on timeout!
      expect(timedOutResult).toEqual({ ok: false, reason: 'aborted' });

      // Pre-Enter timeout on deliver() must ALSO fire onDeliveryFailed and never write \r.
      writes.length = 0;
      let preEnterTimeoutRollback = false;
      mgr.enqueue(s.id, 'C:\\tmp\\hung-paste.png', { system: true, onDeliveryFailed: () => { preEnterTimeoutRollback = true; } });
      await vi.advanceTimersByTimeAsync(260);
      expect(writes).toHaveLength(1);
      dataCb('\x1b[39;1H❯\u00a0 \x1b[K\x1b[44;3HPasting…\x1b[K');
      await vi.advanceTimersByTimeAsync(31_000);
      expect(writes).toHaveLength(1); // NO \r written on timeout!
      expect(preEnterTimeoutRollback).toBe(true);
      expect(mgr.list().find(x => x.id === s.id)?.hasTerminalDraft).toBe(true);
    } finally {
      const closing = mgr.killAll();
      await vi.advanceTimersByTimeAsync(15_000);
      await closing;
      vi.useRealTimers();
      vi.restoreAllMocks();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Claude incremental screenTerm survives >50 MB synchronous output flood without throwing and orders resize after queued writes', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-claude-screen-flood-'));
    let dataCb: (d: string) => void = () => {};
    let exitCb: (e: { exitCode: number }) => void = () => {};
    vi.spyOn(pty, 'spawn').mockImplementation((() => ({
      pid: 9205, cols: 111, rows: 44, process: 'claude', handleFlowControl: false,
      onData: (cb: (d: string) => void) => { dataCb = cb; return { dispose() {} }; },
      onExit: (cb: (e: { exitCode: number }) => void) => { exitCb = cb; return { dispose() {} }; },
      write() {},
      resize() {}, kill() { exitCb({ exitCode: 0 }); },
      pause() {}, resume() {}, clear() {},
    })) as typeof pty.spawn);

    const mgr = new SessionManager({ port: 47899, token: 't', stateDir: tmp, conptyChunking: false });
    try {
      const s = mgr.spawn({ taskId: 'tc5', projectId: 'p1', agent: 'claude', cwd: tmp, prompt: '', cols: 111, rows: 44 });
      const live = (mgr as unknown as { live: Map<string, unknown>; renderLiveScreen: (l: unknown) => Promise<string[]> });
      const rec = live.live.get(s.id)!;

      // 1. Queued 44-row output (prompt at row 36, footer at row 44) followed immediately by resize to 36 rows:
      // resize MUST execute AFTER the queued 44-row write completes, scrolling the top 8 rows off so prompt lands at row index 27 (not 35)!
      dataCb('\x1b[2J\x1b[36;1H❯ prompt-at-row-36\x1b[44;1Hfooter-at-row-44');
      mgr.resize(s.id, 111, 36);
      const afterResize = await live.renderLiveScreen(rec);
      expect(afterResize.findIndex(l => l.includes('❯ prompt-at-row-36'))).toBe(27);

      // 2. Flood 60 x 1 MiB chunks synchronously before xterm drains (would throw `write data discarded` without flow control).
      const bigChunk = 'x'.repeat(1024 * 1024);
      expect(() => {
        for (let i = 0; i < 60; i++) dataCb(bigChunk);
        dataCb('\x1b[?1049h\x1b[2J\x1b[30;1H❯ [Image #9]\x1b[35;3H⏵⏵ bypass permissions on');
      }).not.toThrow();

      const postFlood = await live.renderLiveScreen(rec);
      const parsed = inspectClaudePasteScreen(postFlood);
      expect(parsed.promptText).toBe('[Image #9]');
      expect(parsed.pasting).toBe(false);
    } finally {
      exitCb({ exitCode: 0 });
      await mgr.killAll();
      vi.restoreAllMocks();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('delegation queue pruning & batch coalescing', () => {
  it('prunes stale queued items, coalesces consecutive delegation items respecting FIFO/char cap/batchSeq, and handles coalesceWaitMs hold + urgent bypass', async () => {
    vi.useFakeTimers();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-queue-coalesce-'));
    const writes: string[] = [];
    let dataCb: (d: string) => void = () => {};
    let exitCb: (e: { exitCode: number }) => void = () => {};
    vi.spyOn(pty, 'spawn').mockImplementation((() => ({
      pid: 9206, cols: 120, rows: 36, process: 'agy', handleFlowControl: false,
      onData: (cb: (d: string) => void) => { dataCb = cb; return { dispose() {} }; },
      onExit: (cb: (e: { exitCode: number }) => void) => { exitCb = cb; return { dispose() {} }; },
      write(data: string) { writes.push(data); },
      resize() {}, kill() { exitCb({ exitCode: 0 }); },
      pause() {}, resume() {}, clear() {},
    })) as typeof pty.spawn);

    const mgr = new SessionManager({ port: 47899, token: 't', stateDir: tmp, conptyChunking: false });
    try {
      const s = mgr.spawn({ taskId: 'tq1', projectId: 'p1', agent: 'agy', cwd: tmp, prompt: '' });
      // Enable bracketed paste so multi-line coalesced frames keep newlines intact.
      dataCb('\x1b[?2004h');
      // Enter working state so queued messages wait.
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'PreInvocation', at: Date.now(), payload: { conversationId: 'conv-q1', workspacePaths: [tmp, path.join(tmp, 'agy-hooks')] } });

      // 1. Explicit pruneQueued removes only matching tagged system items, fires onDeliveryFailed, and keeps others + human items.
      const failed: string[] = [];
      const deliveredCtx: Array<{ name: string; coalesced?: boolean; batchSeq?: number }> = [];
      let staleGuard = true;
      mgr.enqueue(s.id, 'child-1 result', {
        system: true,
        tag: 'delegation:c1:result:r1',
        coalesceGroup: 'delegation',
        onDeliveryFailed: () => failed.push('c1'),
        onDelivered: ctx => deliveredCtx.push({ name: 'c1', ...ctx }),
      });
      mgr.enqueue(s.id, 'child-2 result', {
        system: true,
        tag: 'delegation:c2:result:r1',
        coalesceGroup: 'delegation',
        shouldDeliver: () => staleGuard,
        onDeliveryFailed: () => failed.push('c2'),
        onDelivered: ctx => deliveredCtx.push({ name: 'c2', ...ctx }),
      });
      mgr.enqueue(s.id, 'child-3 result', {
        system: true,
        tag: 'delegation:c3:result:r1',
        coalesceGroup: 'delegation',
        onDeliveryFailed: () => failed.push('c3'),
        onDelivered: ctx => deliveredCtx.push({ name: 'c3', ...ctx }),
      });
      mgr.enqueue(s.id, 'child-4 result', {
        system: true,
        tag: 'delegation:c4:result:r1',
        coalesceGroup: 'delegation',
        onDeliveryFailed: () => failed.push('c4'),
        onDelivered: ctx => deliveredCtx.push({ name: 'c4', ...ctx }),
      });
      mgr.enqueue(s.id, 'human follow-up', { system: false });
      expect(mgr.list().find(x => x.id === s.id)?.queued).toBe(5);

      // Explicitly prune c1; mark c2 stale via shouldDeliver guard.
      expect(mgr.pruneQueued(s.id, item => item.system && item.tag?.startsWith('delegation:c1:') === true)).toBe(1);
      expect(failed).toEqual(['c1']);
      expect(mgr.list().find(x => x.id === s.id)?.queued).toBe(4);
      staleGuard = false;

      // Finish parent turn -> c2 is pruned by shouldDeliver; c3 + c4 coalesce into ONE paste; human follow-up stays separate in FIFO order.
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-q1', fullyIdle: true } });
      await vi.advanceTimersByTimeAsync(2500);

      expect(failed).toEqual(['c1', 'c2']);
      expect(writes).toHaveLength(2); // single coalesced payload + '\r'
      expect(writes[0]).toContain('以下 2 个委派任务有新进展');
      expect(writes[0]).toContain('### [1/2]\nchild-3 result');
      expect(writes[0]).toContain('### [2/2]\nchild-4 result');
      expect(writes[0]).not.toContain('child-1');
      expect(writes[0]).not.toContain('child-2');
      expect(writes[0]).not.toContain('human follow-up');
      expect(writes[1]).toBe('\r');
      expect(deliveredCtx).toHaveLength(2);
      expect(deliveredCtx[0].coalesced).toBe(true);
      expect(deliveredCtx[1].coalesced).toBe(true);
      expect(deliveredCtx[0].batchSeq).toBe(deliveredCtx[1].batchSeq);
      expect(mgr.list().find(x => x.id === s.id)?.queued).toBe(1); // human message still queued

      // Parent finishes turn -> human follow-up delivers next cleanly.
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'PreInvocation', at: Date.now(), payload: { conversationId: 'conv-q1' } });
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-q1', fullyIdle: true } });
      await vi.advanceTimersByTimeAsync(2500);
      expect(writes[2]).toContain('human follow-up');
      expect(writes[3]).toBe('\r');
      expect(mgr.list().find(x => x.id === s.id)?.queued).toBe(0);

      // 2. MAX_COALESCE_CHARS strictly bounds the formatted coalesced text (even at 11,968 + 11,968 where header would push > 24,000).
      writes.length = 0;
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'PreInvocation', at: Date.now(), payload: { conversationId: 'conv-q1' } });
      const bigA = 'A'.repeat(11_968);
      const bigB = 'B'.repeat(11_968);
      mgr.enqueue(s.id, bigA, { system: true, coalesceGroup: 'delegation' });
      mgr.enqueue(s.id, bigB, { system: true, coalesceGroup: 'delegation' });
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-q1', fullyIdle: true } });
      await vi.advanceTimersByTimeAsync(2500);
      expect(writes).toHaveLength(2);
      expect(writes[0]).toBe(`\x1b[200~${bigA}\x1b[201~`);
      expect(writes[0].length - '\x1b[200~\x1b[201~'.length).toBeLessThanOrEqual(MAX_COALESCE_CHARS);
      expect(mgr.list().find(x => x.id === s.id)?.queued).toBe(1);

      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'PreInvocation', at: Date.now(), payload: { conversationId: 'conv-q1' } });
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-q1', fullyIdle: true } });
      await vi.advanceTimersByTimeAsync(2500);
      expect(writes[2]).toBe(`\x1b[200~${bigB}\x1b[201~`);
      expect(mgr.list().find(x => x.id === s.id)?.queued).toBe(0);

      // 3. FIFO boundary: delegation -> silent slash / non-delegation peer -> delegation must NEVER coalesce across the middle item.
      writes.length = 0;
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'PreInvocation', at: Date.now(), payload: { conversationId: 'conv-q1' } });
      mgr.enqueue(s.id, 'deleg-first', { system: true, coalesceGroup: 'delegation' });
      mgr.enqueue(s.id, 'peer-middle', { system: true }); // no coalesceGroup (e.g. shoal send/ask)
      mgr.enqueue(s.id, 'deleg-last', { system: true, coalesceGroup: 'delegation' });
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-q1', fullyIdle: true } });
      await vi.advanceTimersByTimeAsync(2500);
      expect(writes).toHaveLength(2);
      expect(writes[0]).toBe('\x1b[200~deleg-first\x1b[201~');
      expect(mgr.list().find(x => x.id === s.id)?.queued).toBe(2);

      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'PreInvocation', at: Date.now(), payload: { conversationId: 'conv-q1' } });
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-q1', fullyIdle: true } });
      await vi.advanceTimersByTimeAsync(2500);
      expect(writes[2]).toBe('\x1b[200~peer-middle\x1b[201~');
      expect(mgr.list().find(x => x.id === s.id)?.queued).toBe(1);

      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'PreInvocation', at: Date.now(), payload: { conversationId: 'conv-q1' } });
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-q1', fullyIdle: true } });
      await vi.advanceTimersByTimeAsync(2500);
      expect(writes[4]).toBe('\x1b[200~deleg-last\x1b[201~');
      expect(mgr.list().find(x => x.id === s.id)?.queued).toBe(0);

      // 4. Fake-timer verification of coalesceWaitMs: holds while active, short-circuits immediately when hold clears,
      // and is immediately bypassed when an urgent notice (no coalesceWaitMs) arrives.
      writes.length = 0;
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'PreInvocation', at: Date.now(), payload: { conversationId: 'conv-q1' } });
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-q1', fullyIdle: true } });
      await vi.advanceTimersByTimeAsync(2500); // pass SETTLE_MS & DELIVERY_GAP_MS with deliveringUntil cleared

      // 4a. Hold + immediate short-circuit when sibling finishes (holdActive -> false)
      let holdActive = true;
      mgr.enqueue(s.id, 'hold-sib-1', {
        system: true,
        coalesceGroup: 'delegation',
        coalesceWaitMs: (now, qAt) => (holdActive ? Math.max(0, 4000 - (now - qAt)) : 0),
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(writes).toHaveLength(0);
      holdActive = false;
      mgr.enqueue(s.id, 'hold-sib-2', {
        system: true,
        coalesceGroup: 'delegation',
        coalesceWaitMs: () => 0,
      });
      await vi.advanceTimersByTimeAsync(600);
      expect(writes).toHaveLength(2);
      expect(writes[0]).toContain('hold-sib-1');
      expect(writes[0]).toContain('hold-sib-2');

      // 4b. Hold + urgent bypass (no coalesceWaitMs)
      writes.length = 0;
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'PreInvocation', at: Date.now(), payload: { conversationId: 'conv-q1' } });
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-q1', fullyIdle: true } });
      await vi.advanceTimersByTimeAsync(2500);
      holdActive = true;
      mgr.enqueue(s.id, 'sibling-1 done', {
        system: true,
        coalesceGroup: 'delegation',
        coalesceWaitMs: (now, qAt) => (holdActive ? Math.max(0, 4000 - (now - qAt)) : 0),
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(writes).toHaveLength(0); // still held for sibling

      // Enqueue an urgent blocked/failed item without coalesceWaitMs -> bypasses hold immediately and coalesces both.
      mgr.enqueue(s.id, 'sibling-2 failed', {
        system: true,
        coalesceGroup: 'delegation',
      });
      await vi.advanceTimersByTimeAsync(600);
      expect(writes).toHaveLength(2);
      expect(writes[0]).toContain('sibling-1 done');
      expect(writes[0]).toContain('sibling-2 failed');
      holdActive = false;

      // 5. Re-enqueueing onto an earlier-visited session inside a callback during drain() must keep queueTimer alive.
      const s2 = mgr.spawn({ taskId: 'tq2', projectId: 'p1', agent: 'agy', cwd: tmp, prompt: '' });
      mgr.hook({ sessionId: s2.id, agent: 'agy', event: 'PreInvocation', at: Date.now(), payload: { conversationId: 'conv-q2', workspacePaths: [tmp, path.join(tmp, 'agy-hooks')] } });
      mgr.hook({ sessionId: s2.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-q2', fullyIdle: true } });
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'PreInvocation', at: Date.now(), payload: { conversationId: 'conv-q1' } });
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-q1', fullyIdle: true } });
      await vi.advanceTimersByTimeAsync(2500);
      writes.length = 0;
      mgr.enqueue(s2.id, 'stale-trigger', {
        system: true,
        shouldDeliver: () => false,
        onDeliveryFailed: () => {
          mgr.enqueue(s.id, 'reenqueued-onto-earlier-session', { system: true });
        },
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(writes.join('')).toContain('reenqueued-onto-earlier-session');

      // 6. extractQueuedSystem preserves original queuedAt so migrating an already-waiting item does NOT reset coalesceWaitMs.
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'PreInvocation', at: Date.now(), payload: { conversationId: 'conv-q1' } });
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-q1', fullyIdle: true } });
      await vi.advanceTimersByTimeAsync(2500);
      writes.length = 0;
      const tEnqueue = Date.now();
      mgr.enqueue(s.id, 'migrated-wait-item', {
        system: true,
        coalesceGroup: 'delegation',
        coalesceWaitMs: (now, qAt) => Math.max(0, 4000 - (now - qAt)),
      });
      await vi.advanceTimersByTimeAsync(3000); // 3000ms already waited; only 1000ms remaining
      expect(writes).toHaveLength(0);
      const extracted = mgr.extractQueuedSystem(s.id);
      expect(extracted).toHaveLength(1);
      expect(extracted[0].queuedAt).toBe(tEnqueue);
      mgr.enqueue(s.id, extracted[0].text, {
        system: extracted[0].system,
        queuedAt: extracted[0].queuedAt,
        coalesceGroup: extracted[0].coalesceGroup,
        coalesceWaitMs: extracted[0].coalesceWaitMs,
      });
      // Advance 1500ms (total 4500ms since original enqueue, only 1500ms since migration) -> MUST deliver now!
      await vi.advanceTimersByTimeAsync(1500);
      expect(writes.join('')).toContain('migrated-wait-item');
    } finally {
      exitCb({ exitCode: 0 });
      await mgr.killAll();
      vi.useRealTimers();
      vi.restoreAllMocks();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('deep-agent post-Enter verification, menu/marker guards & delivery lifecycle logging', () => {
  it('inspectDeliveryScreen / deliveryPromptMatches / deliveryEchoedAbovePrompt handle agy & codex screens, real protocol formats, long titles, and strict chip/placeholder guards', () => {
    // agy empty placeholder inside composer box + trailing blank rows (inline viewport)
    const agyIdle = [
      '评审者「codex」（Codex，第 1 轮）给出了评审结论。',
      '──────────────────────────────────────────',
      '> Auto mode: ask anything or use /help',
      '──────────────────────────────────────────',
      '  Auto · Gemini 4 Neon (High)',
      '',
      '',
      '',
    ];
    expect(inspectDeliveryScreen('agy', agyIdle)).toEqual({
      promptRow: 2,
      menu: false,
      pasting: false,
      busy: false,
      promptText: '',
    });

    // agy stuck paste chip (lines or chars); explicit char-count mismatch MUST NOT fall through to charless branch!
    const agyStuck = [
      '──────────────────────────────────────────',
      '> [Pasted text #1 +33 lines]',
      '──────────────────────────────────────────',
      '  Auto · Gemini 4 Neon (High)',
    ];
    expect(inspectDeliveryScreen('agy', agyStuck)).toEqual({
      promptRow: 1,
      menu: false,
      pasting: false,
      busy: false,
      promptText: '[Pasted text #1 +33 lines]',
    });
    const text34Lines = Array.from({ length: 34 }, (_, i) => `R2 line ${i + 1}`).join('\n');
    expect(deliveryPromptMatches('agy', '[Pasted text #1 +33 lines]', text34Lines)).toBe(true);
    expect(deliveryPromptMatches('agy', '[Pasted text #1 +33 lines]', '单行消息')).toBe(false);
    expect(deliveryPromptMatches('agy', '[Pasted text #1 4262 chars]', 'a'.repeat(4262))).toBe(true);
    expect(deliveryPromptMatches('agy', '[Pasted text #19 9000 chars]', 'a'.repeat(100))).toBe(false);
    expect(deliveryPromptMatches('agy', '[Pasted text #1 4262 chars]', 'short')).toBe(false);

    // agy busy states: queued indicator / spinner / esc to cancel / Generating...
    expect(inspectDeliveryScreen('agy', [
      '▸ 评审者「codex」（Codex，第 2 轮）',
      '──────────────────────────────────────────',
      '> ',
      '──────────────────────────────────────────',
      '  Press up to edit queued messages',
    ]).busy).toBe(true);
    expect(inspectDeliveryScreen('agy', [
      '⠋ Thinking...',
      '──────────────────────────────────────────',
      '> ',
      '──────────────────────────────────────────',
      '  esc to cancel',
    ]).busy).toBe(true);
    expect(inspectDeliveryScreen('agy', [
      'Generating...',
      '──────────────────────────────────────────',
      '> ',
      '──────────────────────────────────────────',
    ]).busy).toBe(true);

    // agy survey overlay (even 5 rows above composer!) & interactive menu must set menu=true and promptRow=-1
    expect(inspectDeliveryScreen('agy', [
      "How's the CLI experience? 1: Bad  2: Fine  3: Good  0: Dismiss",
      '  ',
      '  feedback line 2',
      '  feedback line 3',
      '──────────────────────────────────────────',
      '> ',
      '──────────────────────────────────────────',
    ])).toEqual({
      promptRow: -1,
      menu: true,
      pasting: false,
      busy: false,
      promptText: null,
    });
    expect(inspectDeliveryScreen('agy', [
      'Allow running command?',
      '> 1. Allow once',
      '  2. Deny',
      'Enter to confirm · Esc to cancel',
    ]).menu).toBe(true);

    // Multi-line draft inside `─── ... ───` composer box containing "Press Enter to confirm" MUST NOT trigger menu=true!
    expect(inspectDeliveryScreen('agy', [
      '──────────────────────────────────────────',
      '> Draft instructions:',
      '  Press Enter to confirm',
      '──────────────────────────────────────────',
      '  Auto · Gemini 4 Neon (High)',
    ])).toEqual({
      promptRow: 1,
      menu: false,
      pasting: false,
      busy: false,
      promptText: 'Draft instructions:',
    });

    // agy genuine numbered draft inside composer rules is NOT a menu
    expect(inspectDeliveryScreen('agy', [
      '──────────────────────────────────────────',
      '> 1. first item',
      '  2. second item',
      '──────────────────────────────────────────',
      '  Auto · Gemini 4 Neon (High)',
    ])).toEqual({
      promptRow: 1,
      menu: false,
      pasting: false,
      busy: false,
      promptText: '1. first item',
    });

    // agy markdown blockquote high above non-prompt output must NOT be mistaken for composer
    const markdownWithoutComposer = [
      '> Quoted note in reply',
      ...Array.from({ length: 10 }, (_, i) => `reply line ${i + 1}`),
    ];
    expect(inspectDeliveryScreen('agy', markdownWithoutComposer).promptRow).toBe(-1);

    // codex placeholder vs real draft ("Implement the migration now" MUST NOT be treated as empty placeholder!)
    expect(inspectDeliveryScreen('codex', [
      '› Improve documentation in @filename',
      '  gpt-5.4 high · 95% left',
      '',
      '',
    ])).toEqual({
      promptRow: 0,
      menu: false,
      pasting: false,
      busy: false,
      promptText: '',
    });
    expect(inspectDeliveryScreen('codex', [
      '› Implement {feature}',
      '  gpt-5.4 high · 95% left',
    ]).promptText).toBe('');
    expect(inspectDeliveryScreen('codex', [
      '› Implement the migration now',
      '  gpt-5.4 high · 95% left',
    ]).promptText).toBe('Implement the migration now');
    expect(inspectDeliveryScreen('codex', [
      '› [Pasted Content 4262 chars]',
      '  gpt-5.4 high · 95% left',
    ]).promptText).toBe('[Pasted Content 4262 chars]');
    expect(deliveryPromptMatches('codex', '[Pasted Content 4262 chars]', 'x'.repeat(4262))).toBe(true);
    expect(deliveryPromptMatches('codex', '[Pasted Content 4262 chars]', 'short')).toBe(false);
    expect(inspectDeliveryScreen('codex', [
      '• Working (3s • esc to interrupt)',
      '› ',
    ]).busy).toBe(true);

    // deliveryEchoedAbovePrompt with REAL protocol helpers: 80-char long title R1 vs R2 MUST NOT collide!
    const longTitle = '这是一个长度达到八十字符边界的真实跨模块代码评审委派任务标题用于验证长标题下第一轮与第二轮的区分能力不会因为前缀截断而误判为已回显的回归测试样本标题一二三';
    const r1 = delegationResultText({ id: 'child-1', title: longTitle, agent: 'codex', round: 1, mode: 'review' }, 'VERDICT: FAIL');
    const r2 = delegationResultText({ id: 'child-1', title: longTitle, agent: 'codex', round: 2, mode: 'review' }, 'VERDICT: PASS');
    const r1Line1 = r1.split('\n')[0];
    const r2Line1 = r2.split('\n')[0];
    const screenWithLongR1 = [
      `> ${r1Line1.slice(0, 60)}`,
      r1Line1.slice(60),
      '已处理第一轮评审。',
      '──────────────────────────────────────────',
      '> ',
    ];
    expect(deliveryEchoedAbovePrompt(screenWithLongR1, 4, r2)).toBe(false);
    expect(deliveryEchoedAbovePrompt(screenWithLongR1, 4, r1)).toBe(true);

    // Wrapped CJK line 1 for R2 matches accurately.
    const screenWithWrappedR2 = [
      `> ${r2Line1.slice(0, 55)}`,
      r2Line1.slice(55),
      '──────────────────────────────────────────',
      '> ',
    ];
    expect(deliveryEchoedAbovePrompt(screenWithWrappedR2, 3, r2)).toBe(true);

    // Real formatCoalescedDelegations: same child count (2) with different members MUST NOT false-match!
    const batchOld = formatCoalescedDelegations([
      delegationResultText({ id: 'a1', title: '子任务甲', agent: 'codex', round: 1, mode: 'review' }, 'PASS'),
      delegationResultText({ id: 'a2', title: '子任务乙', agent: 'claude', round: 1, mode: 'review' }, 'PASS'),
    ]);
    const batchNew = formatCoalescedDelegations([
      delegationResultText({ id: 'b1', title: '子任务丙', agent: 'codex', round: 2, mode: 'review' }, 'FAIL'),
      delegationResultText({ id: 'b2', title: '子任务丁', agent: 'claude', round: 2, mode: 'review' }, 'PASS'),
    ]);
    const screenWithOldBatchFull = [
      ...batchOld.split('\n'),
      '──────────────────────────────────────────',
      '> ',
    ];
    expect(deliveryEchoedAbovePrompt(screenWithOldBatchFull, screenWithOldBatchFull.length - 1, batchNew)).toBe(false);
    expect(deliveryEchoedAbovePrompt(screenWithOldBatchFull, screenWithOldBatchFull.length - 1, batchOld)).toBe(true);
    // Same child 1 (`子任务甲`) + different child 2 (`子任务乙` vs `子任务丁`), rendered with Markdown stripping `### `:
    // MUST return false for the new batch so an older partial batch can never mask a swallowed new batch!
    const batchSharedFirst = formatCoalescedDelegations([
      delegationResultText({ id: 'a1', title: '子任务甲', agent: 'codex', round: 1, mode: 'review' }, 'PASS'),
      delegationResultText({ id: 'b2', title: '子任务丁', agent: 'claude', round: 2, mode: 'review' }, 'PASS'),
    ]);
    const screenMarkdownRenderedOldBatch = [
      ...batchOld.split('\n').map(l => l.replace(/^###\s+/, '')),
      '──────────────────────────────────────────',
      '> ',
    ];
    expect(deliveryEchoedAbovePrompt(screenMarkdownRenderedOldBatch, screenMarkdownRenderedOldBatch.length - 1, batchSharedFirst)).toBe(false);
    expect(deliveryEchoedAbovePrompt(screenMarkdownRenderedOldBatch, screenMarkdownRenderedOldBatch.length - 1, batchOld)).toBe(true);
  });

  it('recovers agy stuck composer Enter and fails loud without double-executing when multi-chunk system delegation goes unacked (14:57 incident)', async () => {
    vi.useFakeTimers();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-agy-verify-'));
    const writes: string[] = [];
    let dataCb: (d: string) => void = () => {};
    let exitCb: (e: { exitCode: number }) => void = () => {};
    vi.spyOn(pty, 'spawn').mockImplementation((() => ({
      pid: 9301, cols: 111, rows: 36, process: 'agy', handleFlowControl: false,
      onData: (cb: (d: string) => void) => { dataCb = cb; return { dispose() {} }; },
      onExit: (cb: (e: { exitCode: number }) => void) => { exitCb = cb; return { dispose() {} }; },
      write: (d: string) => { writes.push(d); },
      resize() {}, kill() { exitCb({ exitCode: 0 }); },
      pause() {}, resume() {}, clear() {},
    })) as typeof pty.spawn);

    const drawAgyScreen = (above: string, promptLine: string) => {
      dataCb(`\x1b[2J\x1b[1;1H${above}\x1b[32;1H──────────────────────────────────────────\x1b[33;1H${promptLine}\x1b[K\x1b[34;1H──────────────────────────────────────────\x1b[35;1H  Auto · Gemini 4 Neon (High)`);
    };

    const mgr = new SessionManager({ port: 47899, token: 't', stateDir: tmp, conptyChunking: true });
    try {
      const s = mgr.spawn({ taskId: 'ta1', projectId: 'p1', agent: 'agy', cwd: tmp, prompt: '', cols: 111, rows: 36 });
      dataCb('\x1b[?1049h\x1b[?2004h');
      drawAgyScreen('> 评审者「codex」（Codex，第 1 轮）给出了评审结论。它是只读的，修改由你来做。', '> Auto mode: ask anything');
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'SessionStart', at: Date.now(), payload: { conversationId: 'conv-a1', workspacePaths: [tmp, path.join(tmp, 'agy-hooks')] } });
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-a1', fullyIdle: true } });
      await vi.advanceTimersByTimeAsync(2000);

      // Case 1: agy paste collapses to `[Pasted text #1 +15 lines]` and first Enter is swallowed -> retries Enter once and succeeds.
      const stuckMsg = Array.from({ length: 16 }, (_, i) => `agy 卡住草稿第 ${i + 1} 行`).join('\n');
      mgr.enqueue(s.id, stuckMsg, { system: true });
      await vi.advanceTimersByTimeAsync(260);
      drawAgyScreen('', '> [Pasted text #1 +15 lines]');
      await vi.advanceTimersByTimeAsync(400);
      expect(writes).toHaveLength(2); // paste + initial \r
      expect(writes[1]).toBe('\r');

      await vi.advanceTimersByTimeAsync(2100);
      expect(writes).toHaveLength(3); // single retry \r
      expect(writes[2]).toBe('\r');
      expect(mgr.hook({ sessionId: s.id, agent: 'agy', event: 'PreInvocation', at: Date.now(), payload: { conversationId: 'conv-a1' } }))
        .toEqual({ userTurn: false, systemInjected: true });
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-a1', fullyIdle: true } });
      drawAgyScreen('> 评审者「codex」（Codex，第 1 轮）给出了评审结论。它是只读的，修改由你来做。', '> Auto mode: ask anything');
      await vi.advanceTimersByTimeAsync(2200);

      // Case 2: agy stuck even after retry Enter -> sets hasTerminalDraft=true, rolls back onDeliveryFailed & systemInjected, blocks next item.
      writes.length = 0;
      let stuckRollback = 0;
      mgr.enqueue(s.id, stuckMsg, { system: true, onDeliveryFailed: () => { stuckRollback++; } });
      mgr.enqueue(s.id, 'must-stay-queued-behind-stuck', { system: true });
      await vi.advanceTimersByTimeAsync(260);
      drawAgyScreen('', '> [Pasted text #2 +15 lines]');
      await vi.advanceTimersByTimeAsync(400);
      expect(writes).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(2100);
      expect(writes).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(2500);
      expect(writes).toHaveLength(3);
      expect(stuckRollback).toBe(1);
      expect(mgr.list().find(x => x.id === s.id)?.hasTerminalDraft).toBe(true);
      expect(mgr.list().find(x => x.id === s.id)?.queued).toBe(1);

      // Reset stuck draft cleanly.
      mgr.dropQueued(s.id);
      expect(mgr.clearInput(s.id, '\x15')).toBe(true);
      mgr.input(s.id, 'manual\r');
      expect(mgr.hook({ sessionId: s.id, agent: 'agy', event: 'PreInvocation', at: Date.now(), payload: { conversationId: 'conv-a1' } }))
        .toEqual({ userTurn: true });
      mgr.hook({ sessionId: s.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-a1', fullyIdle: true } });
      drawAgyScreen('> 评审者「codex」（Codex，第 1 轮）给出了评审结论。它是只读的，修改由你来做。', '> Auto mode: ask anything');
      await vi.advanceTimersByTimeAsync(5200);

      // Case 3 (14:57 incident): >4096B multi-chunk R2 delegation paste + Enter goes unacked on empty `> ` prompt while R1 stays above.
      // MUST NEVER blindly re-paste (zero double-execution!), MUST roll back markers/callbacks, unlock queue, log deliveryId + inject-unacked, and surface turnError!
      writes.length = 0;
      let deliveredCount = 0;
      let failedCount = 0;
      const r2Payload = delegationResultText(
        { id: 'c-r2', title: 'codex', agent: 'codex', round: 2, mode: 'review' },
        'VERDICT: FAIL - 详情说明\n'.repeat(220),
      );
      expect(Buffer.byteLength(r2Payload, 'utf8')).toBeGreaterThan(4096);
      mgr.enqueue(s.id, r2Payload, {
        system: true,
        coalesceGroup: 'delegation',
        onDelivered: () => { deliveredCount++; },
        onDeliveryFailed: () => { failedCount++; },
      });
      await vi.advanceTimersByTimeAsync(260);
      await vi.advanceTimersByTimeAsync(1000);
      const firstAttemptWriteCount = writes.length;
      expect(firstAttemptWriteCount).toBeGreaterThan(3);
      expect(writes.at(-1)).toBe('\r');
      expect(deliveredCount).toBe(1);
      expect(failedCount).toBe(0);

      // At T+3s (< 6s unacked threshold): still waiting, no rollback or turnError yet.
      await vi.advanceTimersByTimeAsync(3000);
      expect(writes).toHaveLength(firstAttemptWriteCount);
      expect(failedCount).toBe(0);
      expect(mgr.list().find(x => x.id === s.id)?.turnError).toBeUndefined();

      // Cross T+6s -> fails loud WITHOUT re-pasting a second copy!
      await vi.advanceTimersByTimeAsync(4000);
      expect(writes).toHaveLength(firstAttemptWriteCount); // ZERO duplicate paste or Enter!
      expect(deliveredCount).toBe(1);
      expect(failedCount).toBe(1);
      const unackedInfo = mgr.list().find(x => x.id === s.id)!;
      expect(unackedInfo.turnError?.kind).toBe('error');
      expect(unackedInfo.turnError?.message).toContain('自动回传');

      // Next manual PreInvocation MUST be userTurn: true (no leaked systemInjected!) AND clears turnError!
      expect(mgr.hook({ sessionId: s.id, agent: 'agy', event: 'PreInvocation', at: Date.now(), payload: { conversationId: 'conv-a1' } }))
        .toEqual({ userTurn: true });
      expect(mgr.list().find(x => x.id === s.id)?.turnError).toBeUndefined();

      // Verify correlated lifecycle events exist with deliveryId and NEVER leak raw prompt text.
      const evLines = fs.readFileSync(path.join(tmp, 'events.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>);
      const unackedEv = evLines.find(e => e.kind === 'inject-unacked' && e.reason === 'no-turn-hook');
      expect(unackedEv).toBeDefined();
      expect(typeof unackedEv?.deliveryId).toBe('number');
      expect(evLines.some(e => e.kind === 'inject' && e.deliveryId === unackedEv?.deliveryId)).toBe(true);
      expect(evLines.some(e => e.kind === 'inject-enter' && e.deliveryId === unackedEv?.deliveryId && e.agent === 'agy')).toBe(true);
      expect(evLines.some(e => e.kind === 'inject-enter-retry' && e.agent === 'agy')).toBe(true);
      for (const e of evLines) {
        expect(JSON.stringify(e)).not.toContain('VERDICT: FAIL');
        expect(JSON.stringify(e)).not.toContain('agy 卡住草稿');
      }
    } finally {
      exitCb({ exitCode: 0 });
      await mgr.killAll();
      vi.useRealTimers();
      vi.restoreAllMocks();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('enforces menu/survey blocking, missing-start-hook marker cleanup, screenTerm resync, inject-aborted logs, and codex recovery', async () => {
    vi.useFakeTimers();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-postenter-guards-'));
    const writesByAgent = new Map<string, string[]>();
    const dataCbs = new Map<string, (d: string) => void>();
    const exitCbs = new Map<string, (e: { exitCode: number }) => void>();
    vi.spyOn(pty, 'spawn').mockImplementation(((file: string) => {
      const key = writesByAgent.has(file) ? `${file}#2` : file;
      const writes: string[] = [];
      writesByAgent.set(key, writes);
      return {
        pid: 9310 + writesByAgent.size, cols: 111, rows: 36, process: file, handleFlowControl: false,
        onData: (cb: (d: string) => void) => { dataCbs.set(key, cb); return { dispose() {} }; },
        onExit: (cb: (e: { exitCode: number }) => void) => { exitCbs.set(key, cb); return { dispose() {} }; },
        write: (d: string) => { writes.push(d); },
        resize() {}, kill() { exitCbs.get(key)?.({ exitCode: 0 }); },
        pause() {}, resume() {}, clear() {},
      };
    }) as typeof pty.spawn);

    const mgr = new SessionManager({ port: 47899, token: 't', stateDir: tmp, conptyChunking: true });
    try {
      // --- Session A: agy with NO hooks ever seen (`hookSeen === false`) -> must NOT flag unacked turnError ---
      const sNoHook = mgr.spawn({ taskId: 'tg0', projectId: 'p1', agent: 'agy', cwd: tmp, prompt: '', cols: 111, rows: 36 });
      const key0 = [...writesByAgent.keys()][0];
      const w0 = writesByAgent.get(key0)!;
      const d0 = dataCbs.get(key0)!;
      d0('\x1b[?1049h\x1b[?2004h\x1b[32;1H──────────────────────────────────────────\x1b[33;1H> \x1b[34;1H──────────────────────────────────────────');
      // Release agy's launch gate via statusline RateLimits (keeps hookSeen === false since RateLimits is not a lifecycle hook).
      mgr.hook({
        sessionId: sNoHook.id,
        agent: 'agy',
        event: 'RateLimits',
        at: Date.now(),
        payload: { quota: { 'gemini-5h': { remaining_fraction: 0.9 } }, cycle_mode: 'auto' },
      });
      await vi.advanceTimersByTimeAsync(6000);
      mgr.enqueue(sNoHook.id, 'no-hook-system-msg', { system: true });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(w0).toEqual(['\x1b[200~no-hook-system-msg\x1b[201~', '\r']);
      expect(mgr.list().find(x => x.id === sNoHook.id)?.turnError).toBeUndefined();

      // --- Session B: agy with hooks live ---
      const sAgy = mgr.spawn({ taskId: 'tg1', projectId: 'p1', agent: 'agy', cwd: tmp, prompt: '', cols: 111, rows: 36 });
      const key1 = [...writesByAgent.keys()][1];
      const w1 = writesByAgent.get(key1)!;
      const d1 = dataCbs.get(key1)!;
      const drawAgy = (above: string, prompt = '> Auto mode: ask anything') => {
        d1(`\x1b[2J\x1b[1;1H${above}\x1b[32;1H──────────────────────────────────────────\x1b[33;1H${prompt}\x1b[K\x1b[34;1H──────────────────────────────────────────`);
      };
      d1('\x1b[?1049h\x1b[?2004h');
      drawAgy('');
      mgr.hook({ sessionId: sAgy.id, agent: 'agy', event: 'SessionStart', at: Date.now(), payload: { conversationId: 'conv-g1', workspacePaths: [tmp, path.join(tmp, 'agy-hooks')] } });
      mgr.hook({ sessionId: sAgy.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-g1', fullyIdle: true } });
      await vi.advanceTimersByTimeAsync(2000);

      // Guard 1 (BLOCKING #4): Fast turn emits spinner then returns to empty prompt WITHOUT PreInvocation or Stop ->
      // MUST roll back systemInjectedPending + onDeliveryFailed so next manual PreInvocation is userTurn: true (NEVER systemInjected!), and NO turnError!
      let missingHookRollback = 0;
      mgr.enqueue(sAgy.id, 'fast-turn-missing-hook', { system: true, onDeliveryFailed: () => { missingHookRollback++; } });
      await vi.advanceTimersByTimeAsync(700);
      expect(w1).toHaveLength(2);
      d1('\x1b[2J\x1b[31;1H⠋ Thinking...\x1b[35;1Hesc to cancel');
      await vi.advanceTimersByTimeAsync(200);
      drawAgy('Done fast.');
      await vi.advanceTimersByTimeAsync(2500);
      expect(w1).toHaveLength(2);
      expect(missingHookRollback).toBe(1);
      expect(mgr.list().find(x => x.id === sAgy.id)?.turnError).toBeUndefined();
      // Next manual turn arriving within 15s MUST be attributed as userTurn: true!
      expect(mgr.hook({ sessionId: sAgy.id, agent: 'agy', event: 'PreInvocation', at: Date.now(), payload: { conversationId: 'conv-g1' } }))
        .toEqual({ userTurn: true });
      mgr.hook({ sessionId: sAgy.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-g1', fullyIdle: true } });
      await vi.advanceTimersByTimeAsync(2200);

      // Guard 1b (BLOCKING #4 busy-watch): Turn stays busy at T+2s then returns to idle at T+3s without hooks -> rolls back cleanly!
      w1.length = 0;
      let busyWatchRollback = 0;
      mgr.enqueue(sAgy.id, 'busy-then-idle-no-hook', { system: true, onDeliveryFailed: () => { busyWatchRollback++; } });
      await vi.advanceTimersByTimeAsync(700);
      d1('\x1b[2J\x1b[31;1H⠋ Working...\x1b[32;1H──────────────────────────────────────────\x1b[33;1H> \x1b[34;1H──────────────────────────────────────────\x1b[35;1Hesc to cancel');
      await vi.advanceTimersByTimeAsync(2200); // T+2s sees busy, keeps watching
      expect(busyWatchRollback).toBe(0);
      drawAgy('Finished silently.');
      await vi.advanceTimersByTimeAsync(1200); // T+3s sees idle return -> rolls back!
      expect(busyWatchRollback).toBe(1);
      expect(mgr.hook({ sessionId: sAgy.id, agent: 'agy', event: 'PreInvocation', at: Date.now(), payload: { conversationId: 'conv-g1' } }))
        .toEqual({ userTurn: true });
      mgr.hook({ sessionId: sAgy.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-g1', fullyIdle: true } });
      await vi.advanceTimersByTimeAsync(2200);

      // Guard 1c (BLOCKING #4 Stop without start hook): Stop arrives with no prior PreInvocation -> releases leaked systemInjectedPending!
      w1.length = 0;
      mgr.enqueue(sAgy.id, 'stop-without-start-hook', { system: true });
      await vi.advanceTimersByTimeAsync(700);
      mgr.hook({ sessionId: sAgy.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-g1', fullyIdle: true } });
      expect(mgr.hook({ sessionId: sAgy.id, agent: 'agy', event: 'PreInvocation', at: Date.now(), payload: { conversationId: 'conv-g1' } }))
        .toEqual({ userTurn: true });
      mgr.hook({ sessionId: sAgy.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-g1', fullyIdle: true } });
      drawAgy('');
      await vi.advanceTimersByTimeAsync(2200);

      // Guard 1d (R2 BLOCKING #3a): Manual typed submit (`hello\r`) or bare `\r` on empty prompt during post-Enter wait MUST roll back systemInjected!
      w1.length = 0;
      let manualSubmitRollback = 0;
      mgr.enqueue(sAgy.id, 'unacked-before-manual-submit', { system: true, onDeliveryFailed: () => { manualSubmitRollback++; } });
      await vi.advanceTimersByTimeAsync(700);
      await vi.advanceTimersByTimeAsync(2200); // T+2s confirms empty prompt, enters 6s wait
      mgr.input(sAgy.id, 'my manual prompt\r');
      expect(manualSubmitRollback).toBe(1);
      expect(mgr.hook({ sessionId: sAgy.id, agent: 'agy', event: 'PreInvocation', at: Date.now(), payload: { conversationId: 'conv-g1' } }))
        .toEqual({ userTurn: true });
      mgr.hook({ sessionId: sAgy.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-g1', fullyIdle: true } });
      drawAgy('');
      await vi.advanceTimersByTimeAsync(5200);

      // Guard 1e (R2 BLOCKING #3b): Unrelated non-empty draft at prompt during post-Enter verify MUST roll back systemInjected & callbacks!
      w1.length = 0;
      let mismatchRollback = 0;
      mgr.enqueue(sAgy.id, 'system-msg-mismatched', { system: true, onDeliveryFailed: () => { mismatchRollback++; } });
      await vi.advanceTimersByTimeAsync(700);
      drawAgy('', '> completely different user draft');
      await vi.advanceTimersByTimeAsync(2200);
      expect(mismatchRollback).toBe(1);
      expect(mgr.hook({ sessionId: sAgy.id, agent: 'agy', event: 'PreInvocation', at: Date.now(), payload: { conversationId: 'conv-g1' } }))
        .toEqual({ userTurn: true });
      mgr.hook({ sessionId: sAgy.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-g1', fullyIdle: true } });
      drawAgy('');
      await vi.advanceTimersByTimeAsync(2200);

      // Guard 1f (R2 BLOCKING #4): Active busy turn without start hook past 8s AND 15s MUST hold queued item 2 AND MUST NOT fire onDeliveryFailed!
      w1.length = 0;
      let longBusyFailed = 0;
      mgr.enqueue(sAgy.id, 'long-busy-turn-1', { system: true, onDeliveryFailed: () => { longBusyFailed++; } });
      await vi.advanceTimersByTimeAsync(700);
      d1('\x1b[2J\x1b[31;1H⠋ Working...\x1b[32;1H──────────────────────────────────────────\x1b[33;1H> \x1b[34;1H──────────────────────────────────────────\x1b[35;1Hesc to cancel');
      mgr.enqueue(sAgy.id, 'queued-behind-long-busy-turn-2', { system: true });
      await vi.advanceTimersByTimeAsync(18_000); // past BOTH 8s DELIVERY_INFLIGHT_MS and 15s SYSTEM_INJECT_TTL_MS!
      expect(w1).toHaveLength(2); // Turn 2 NEVER interleaved into live Turn 1!
      expect(longBusyFailed).toBe(0); // Turn 1 NEVER falsely rolled back while still running!
      expect(mgr.list().find(x => x.id === sAgy.id)?.queued).toBe(1);
      // Once Turn 1 finishes (Stop + idle screen), Turn 2 drains cleanly!
      mgr.hook({ sessionId: sAgy.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-g1', fullyIdle: true } });
      drawAgy('Turn 1 complete.');
      await vi.advanceTimersByTimeAsync(2200);
      expect(w1.join('')).toContain('queued-behind-long-busy-turn-2');
      mgr.hook({ sessionId: sAgy.id, agent: 'agy', event: 'PreInvocation', at: Date.now(), payload: { conversationId: 'conv-g1' } });
      mgr.hook({ sessionId: sAgy.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-g1', fullyIdle: true } });
      drawAgy('');
      await vi.advanceTimersByTimeAsync(2200);

      // Guard 2: Delivered text echoed above empty prompt without hook -> rolls back marker, NO turnError!
      w1.length = 0;
      const echoedMsg = delegationResultText({ id: 'echo-1', title: 'echo-guard', agent: 'codex', round: 2, mode: 'review' }, 'PASS');
      mgr.enqueue(sAgy.id, echoedMsg, { system: true });
      await vi.advanceTimersByTimeAsync(700);
      expect(w1).toHaveLength(2);
      drawAgy(`> ${echoedMsg.split('\n')[0]}`);
      await vi.advanceTimersByTimeAsync(7000);
      expect(w1).toHaveLength(2);
      expect(mgr.list().find(x => x.id === sAgy.id)?.turnError).toBeUndefined();
      expect(mgr.hook({ sessionId: sAgy.id, agent: 'agy', event: 'PreInvocation', at: Date.now(), payload: { conversationId: 'conv-g1' } }))
        .toEqual({ userTurn: true });
      mgr.hook({ sessionId: sAgy.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-g1', fullyIdle: true } });
      drawAgy('');
      await vi.advanceTimersByTimeAsync(2200);

      // Guard 3 (BLOCKING #3): Survey overlay during post-Enter MUST block queued item 2 until overlay clears!
      w1.length = 0;
      let surveyRollback = 0;
      mgr.enqueue(sAgy.id, 'survey-blocked-1', { system: true, onDeliveryFailed: () => { surveyRollback++; } });
      await vi.advanceTimersByTimeAsync(700);
      expect(w1).toHaveLength(2);
      d1("\x1b[2J\x1b[31;1HHow's the CLI experience? 1: Bad  2: Fine  3: Good  0: Dismiss\x1b[32;1H──────────────────────────────────────────\x1b[33;1H> survey-blocked-1\x1b[34;1H──────────────────────────────────────────");
      mgr.enqueue(sAgy.id, 'survey-queued-2', { system: true });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(w1).toHaveLength(2); // Item 2 NEVER pasted into open survey!
      expect(surveyRollback).toBe(1);
      expect(mgr.list().find(x => x.id === sAgy.id)?.queued).toBe(1);

      // Once survey dismisses and clean idle prompt returns -> item 2 delivers automatically!
      drawAgy('');
      await vi.advanceTimersByTimeAsync(1000);
      expect(w1.join('')).toContain('survey-queued-2');
      expect(w1.at(-1)).toBe('\r');
      mgr.hook({ sessionId: sAgy.id, agent: 'agy', event: 'PreInvocation', at: Date.now(), payload: { conversationId: 'conv-g1' } });
      mgr.hook({ sessionId: sAgy.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-g1', fullyIdle: true } });
      drawAgy('');
      await vi.advanceTimersByTimeAsync(2200);

      // Guard 3b (BLOCKING #3 pre-Enter): Survey pops up mid-paste before Enter -> aborts with `menu-open` and NEVER writes `\r`!
      w1.length = 0;
      let preEnterMenuRollback = 0;
      mgr.enqueue(sAgy.id, 'mid-paste-menu-msg', { system: true, onDeliveryFailed: () => { preEnterMenuRollback++; } });
      await vi.advanceTimersByTimeAsync(260); // paste written, waiting 300ms for Enter
      expect(w1).toHaveLength(1);
      d1("\x1b[2J\x1b[31;1HHow's the CLI experience? 1: Bad  2: Fine  3: Good  0: Dismiss\x1b[32;1H──────────────────────────────────────────\x1b[33;1H> \x1b[34;1H──────────────────────────────────────────");
      await vi.advanceTimersByTimeAsync(600);
      expect(w1).toHaveLength(1); // NO `\r` written into survey!
      expect(preEnterMenuRollback).toBe(1);
      // Clear draft & survey
      drawAgy('');
      mgr.input(sAgy.id, '\x03');
      mgr.hook({ sessionId: sAgy.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-g1', fullyIdle: true } });
      await vi.advanceTimersByTimeAsync(5200);

      // Guard 3c (R2 BLOCKING #2 + NON-BLOCKING #1): pre-deliver menu overlay holds queued item and correlates queueItemId when menu clears!
      w1.length = 0;
      d1("\x1b[2J\x1b[28;1HHow's the CLI experience? 1: Bad  2: Fine  3: Good  0: Dismiss\x1b[32;1H──────────────────────────────────────────\x1b[33;1H> \x1b[34;1H──────────────────────────────────────────");
      mgr.enqueue(sAgy.id, 'pre-deliver-menu-held', { system: true });
      await vi.advanceTimersByTimeAsync(1500);
      expect(w1).toHaveLength(0); // Held cleanly before pasting!
      drawAgy('');
      await vi.advanceTimersByTimeAsync(1000);
      expect(w1.join('')).toContain('pre-deliver-menu-held');
      expect(w1.at(-1)).toBe('\r');
      mgr.hook({ sessionId: sAgy.id, agent: 'agy', event: 'PreInvocation', at: Date.now(), payload: { conversationId: 'conv-g1' } });
      mgr.hook({ sessionId: sAgy.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-g1', fullyIdle: true } });
      drawAgy('');
      await vi.advanceTimersByTimeAsync(2200);

      // Guard 3d (R2 BLOCKING #2c): Multi-line draft inside composer rules containing "Press Enter to confirm" MUST submit cleanly (NOT aborted as menu-open)!
      w1.length = 0;
      mgr.enqueue(sAgy.id, 'Please follow:\nPress Enter to confirm', { system: true });
      await vi.advanceTimersByTimeAsync(260);
      d1('\x1b[2J\x1b[32;1H──────────────────────────────────────────\x1b[33;1H> Please follow:\x1b[34;1H  Press Enter to confirm\x1b[35;1H──────────────────────────────────────────\x1b[36;1H  Auto · Gemini 4 Neon');
      await vi.advanceTimersByTimeAsync(500);
      expect(w1.at(-1)).toBe('\r'); // Enter submitted cleanly!
      mgr.hook({ sessionId: sAgy.id, agent: 'agy', event: 'PreInvocation', at: Date.now(), payload: { conversationId: 'conv-g1' } });
      mgr.hook({ sessionId: sAgy.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-g1', fullyIdle: true } });
      drawAgy('');
      await vi.advanceTimersByTimeAsync(2200);

      // Guard 4: shouldDeliver() flips false before T+6s -> rolls back without setting turnError!
      w1.length = 0;
      let stillValid = true;
      let staleFailed = 0;
      mgr.enqueue(sAgy.id, 'stale-before-unacked', {
        system: true,
        shouldDeliver: () => stillValid,
        onDeliveryFailed: () => { staleFailed++; },
      });
      await vi.advanceTimersByTimeAsync(700);
      expect(w1).toHaveLength(2);
      stillValid = false;
      await vi.advanceTimersByTimeAsync(7000);
      expect(w1).toHaveLength(2);
      expect(staleFailed).toBe(1);
      expect(mgr.list().find(x => x.id === sAgy.id)?.turnError).toBeUndefined();

      // Guard 5: Human message (`system: false`) unacked on empty prompt -> NEVER flags system turnError and NEVER re-pastes!
      await vi.advanceTimersByTimeAsync(2200);
      w1.length = 0;
      mgr.enqueue(sAgy.id, 'human-typed-msg', { immediate: true });
      await vi.advanceTimersByTimeAsync(700);
      expect(w1).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(7000);
      expect(w1).toHaveLength(2);
      expect(mgr.list().find(x => x.id === sAgy.id)?.turnError).toBeUndefined();

      // Guard 6: Mid-paste user typing & Enter-wait PermissionRequest both emit deliveryId-correlated `inject-aborted` logs!
      await vi.advanceTimersByTimeAsync(2200);
      w1.length = 0;
      mgr.enqueue(sAgy.id, 'z'.repeat(4100), { system: true });
      await vi.advanceTimersByTimeAsync(260);
      mgr.input(sAgy.id, 'a');
      mgr.input(sAgy.id, '\r');
      mgr.hook({ sessionId: sAgy.id, agent: 'agy', event: 'PreInvocation', at: Date.now(), payload: { conversationId: 'conv-g1' } });
      mgr.hook({ sessionId: sAgy.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-g1', fullyIdle: true } });
      await vi.advanceTimersByTimeAsync(5200);
      mgr.enqueue(sAgy.id, 'perm-abort-msg', { system: true });
      await vi.advanceTimersByTimeAsync(260);
      mgr.hook({ sessionId: sAgy.id, agent: 'agy', event: 'PermissionRequest', at: Date.now(), payload: { conversationId: 'conv-g1', tool_name: 'Bash' } });

      // Guard 7 (NON-BLOCKING #2): agy >2MB synchronous burst triggers screenTerm resync without throwing and avoids false unacked error!
      mgr.input(sAgy.id, '\x03'); // clear partial draft left by Guard 6 PermissionRequest abort
      mgr.hook({ sessionId: sAgy.id, agent: 'agy', event: 'Stop', at: Date.now(), payload: { conversationId: 'conv-g1', fullyIdle: true } });
      drawAgy('');
      await vi.advanceTimersByTimeAsync(5200);
      w1.length = 0;
      mgr.enqueue(sAgy.id, 'post-resync-delivery', { system: true });
      await vi.advanceTimersByTimeAsync(700);
      d1('x'.repeat(2_200_000) + '\x1b[2J\x1b[32;1H──────────────────────────────────────────\x1b[33;1H> \x1b[34;1H──────────────────────────────────────────');
      await vi.advanceTimersByTimeAsync(7000);
      expect(mgr.list().find(x => x.id === sAgy.id)?.turnError).toBeUndefined();

      // --- Session C: codex stuck `[Pasted Content ...]` retry + unacked fail-loud + resync ---
      const sCodex = mgr.spawn({ taskId: 'tg2', projectId: 'p1', agent: 'codex', cwd: tmp, prompt: '', cols: 111, rows: 36 });
      const key2 = [...writesByAgent.keys()][2];
      const w2 = writesByAgent.get(key2)!;
      const d2 = dataCbs.get(key2)!;
      d2('\x1b[?2004h\x1b[2J\x1b[1;1H› Improve documentation in @filename\r\n  gpt-5.4 high · 95% left');
      mgr.hook({ sessionId: sCodex.id, agent: 'codex', event: 'SessionStart', at: Date.now(), payload: { session_id: 'cx-g1', source: 'startup' } });
      mgr.hook({ sessionId: sCodex.id, agent: 'codex', event: 'Stop', at: Date.now(), payload: { session_id: 'cx-g1' } });
      await vi.advanceTimersByTimeAsync(2000);

      // Codex stuck `[Pasted Content N chars]` -> single retry Enter -> succeeds!
      const codexPayload = 'Codex 委派正文 ' + 'k'.repeat(250);
      mgr.enqueue(sCodex.id, codexPayload, { system: true });
      await vi.advanceTimersByTimeAsync(260);
      d2(`\x1b[2J\x1b[1;1H› [Pasted Content ${codexPayload.length} chars]\r\n  gpt-5.4 high · 95% left`);
      await vi.advanceTimersByTimeAsync(1000);
      expect(w2).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(2100);
      expect(w2).toHaveLength(3);
      expect(w2[2]).toBe('\r');
      expect(mgr.hook({ sessionId: sCodex.id, agent: 'codex', event: 'UserPromptSubmit', at: Date.now(), payload: { session_id: 'cx-g1' } }))
        .toEqual({ userTurn: false, systemInjected: true });

      // Codex unacked on empty prompt -> NO duplicate paste, rolls back & surfaces turnError!
      mgr.hook({ sessionId: sCodex.id, agent: 'codex', event: 'Stop', at: Date.now(), payload: { session_id: 'cx-g1' } });
      d2('\x1b[2J\x1b[1;1H› Improve documentation in @filename\r\n  gpt-5.4 high · 95% left');
      await vi.advanceTimersByTimeAsync(2200);
      w2.length = 0;
      let codexFailed = 0;
      mgr.enqueue(sCodex.id, 'codex-swallowed-system', { system: true, onDeliveryFailed: () => { codexFailed++; } });
      await vi.advanceTimersByTimeAsync(800);
      expect(w2).toEqual(['\x1b[200~codex-swallowed-system\x1b[201~', '\r']);
      await vi.advanceTimersByTimeAsync(7000);
      expect(w2).toEqual(['\x1b[200~codex-swallowed-system\x1b[201~', '\r']); // ZERO duplicate paste!
      expect(codexFailed).toBe(1);
      expect(mgr.list().find(x => x.id === sCodex.id)?.turnError?.kind).toBe('error');

      // Codex >2MB burst resync & clean exit disposal
      d2('y'.repeat(2_200_000) + '\x1b[2J\x1b[1;1H› ');
      await vi.advanceTimersByTimeAsync(100);

      const evLines = fs.readFileSync(path.join(tmp, 'events.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>);
      expect(evLines.some(e => e.kind === 'inject-aborted' && e.stage === 'paste' && e.reason === 'user-input' && typeof e.deliveryId === 'number')).toBe(true);
      expect(evLines.some(e => e.kind === 'inject-aborted' && e.stage === 'enter' && e.reason === 'permission-request')).toBe(true);
      expect(evLines.some(e => e.kind === 'inject-aborted' && e.stage === 'enter' && e.reason === 'menu-open')).toBe(true);
      expect(evLines.some(e => e.kind === 'inject-menu-blocked' && e.stage === 'post-enter')).toBe(true);
      const preDeliverMenuEv = evLines.find(e => e.kind === 'inject-menu-blocked' && e.stage === 'pre-deliver');
      expect(preDeliverMenuEv?.queueItemId).toBeTruthy();
      expect(evLines.some(e => e.kind === 'inject' && e.queueItemId === preDeliverMenuEv?.queueItemId)).toBe(true);
      expect(evLines.some(e => e.kind === 'inject-unacked' && e.reason === 'prompt-mismatch')).toBe(true);
      expect(evLines.some(e => e.kind === 'inject-unacked' && e.reason === 'missing-start-hook')).toBe(true);
      expect(evLines.some(e => e.kind === 'inject-unacked' && e.reason === 'screen-resynced')).toBe(true);
      expect(evLines.some(e => e.kind === 'inject-enter' && e.agent === 'codex')).toBe(true);
      expect(evLines.some(e => e.kind === 'inject-unacked' && e.agent === 'codex' && e.reason === 'no-turn-hook')).toBe(true);
    } finally {
      for (const cb of exitCbs.values()) cb({ exitCode: 0 });
      await mgr.killAll();
      vi.useRealTimers();
      vi.restoreAllMocks();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('answerPrompt paces multi-key arrow+Enter sequences, honors DECCKM, and clears blocked without polluting draft', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-prompt-arrow-'));
    const writes: string[] = [];
    let emitData: (d: string) => void = () => {};
    let emitExit: (e: { exitCode: number }) => void = () => {};
    vi.useFakeTimers();
    const spawnSpy = vi.spyOn(pty, 'spawn').mockImplementation(() => ({
      pid: 77777,
      write: (d: string) => { writes.push(d); },
      resize: () => {},
      kill: () => {},
      onData: (cb: (d: string) => void) => { emitData = cb; return { dispose: () => {} }; },
      onExit: (cb: (e: { exitCode: number }) => void) => { emitExit = cb; return { dispose: () => {} }; },
    }) as unknown as pty.IPty);
    const mgr = new SessionManager({ stateDir: tmp, port: 19999, token: 'tok', conptyChunking: true });
    try {
      const s = mgr.spawn({ taskId: 't-pi', agent: 'pi', cwd: tmp, prompt: '' });
      mgr.hook({ sessionId: s.id, agent: 'pi', event: 'SessionStart', at: Date.now(), payload: {} });
      emitData('\x1b[?1h'); // Enable DECCKM application cursor keys
      mgr.hook({ sessionId: s.id, agent: 'pi', event: 'PermissionRequest', at: Date.now(), payload: { tool_name: 'confirm' } });
      expect(mgr.list().find(x => x.id === s.id)?.blocked).toBe('permission');

      const w = mgr.promptWait(s.id)!;
      expect(w).not.toBeNull();
      expect(mgr.answerPrompt(s.id, w.waitSeq, w.outSeq, '\x1b[B\r')).toBe('ok');
      // Immediately writes the first arrow key (translated to SS3 under DECCKM), then paces `\r` after CONPTY_WRITE_GAP_MS.
      expect(writes).toEqual(['\x1bOB']);
      expect(mgr.list().find(x => x.id === s.id)?.blocked).toBeUndefined();
      expect(mgr.list().find(x => x.id === s.id)?.hasTerminalDraft).toBeFalsy();

      await vi.advanceTimersByTimeAsync(25);
      expect(writes).toEqual(['\x1bOB', '\r']);
      expect(mgr.list().find(x => x.id === s.id)?.hasTerminalDraft).toBeFalsy();
    } finally {
      emitExit({ exitCode: 0 });
      await mgr.killAll();
      spawnSpy.mockRestore();
      vi.useRealTimers();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('codex peerAuthFile lifecycle: on-demand random file without token in argv, case-insensitive env strip, PID-safe orphan pruning, and strict policy respect', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-codex-peerauth-'));
    const codexHome = path.join(tmp, 'codex-home');
    fs.mkdirSync(codexHome, { recursive: true });
    const prevHome = process.env.CODEX_HOME;
    const prevOuterAuthFile = process.env.WorkBench_Peer_Auth_File;
    process.env.CODEX_HOME = codexHome;
    // Mixed-case outer env var verifies case-insensitive stripping on Windows and POSIX.
    process.env.WorkBench_Peer_Auth_File = path.join(tmp, 'leaked-outer.json');

    const spawns: { args: string[]; env: Record<string, string>; emitExit: (e: { exitCode: number }) => void }[] = [];
    let shouldThrow = false;
    const spawnSpy = vi.spyOn(pty, 'spawn').mockImplementation(((_f: string, args: string[] | string, opts: { env: Record<string, string> }) => {
      if (shouldThrow) throw new Error('boom-spawn');
      let onExitCb: (e: { exitCode: number }) => void = () => {};
      const rec = {
        args: Array.isArray(args) ? [...args] : [args],
        env: { ...opts.env },
        emitExit: (e: { exitCode: number }) => onExitCb(e),
      };
      spawns.push(rec);
      return {
        pid: 88000 + spawns.length, cols: 120, rows: 36, process: 'codex', handleFlowControl: false,
        onData: () => ({ dispose() {} }),
        onExit: (cb: (e: { exitCode: number }) => void) => { onExitCb = cb; return { dispose() {} }; },
        write() {}, resize() {}, kill() {}, pause() {}, resume() {}, clear() {},
      };
    }) as unknown as typeof pty.spawn);

    const extractAuthFile = (args: string[]) => {
      const prefix = 'shell_environment_policy.set.WORKBENCH_PEER_AUTH_FILE=';
      const hit = args.find(a => a.startsWith(prefix));
      return hit ? JSON.parse(hit.slice(prefix.length)) as string : '';
    };

    const mgr = new SessionManager({ port: 47911, token: 'hook-tok', stateDir: tmp });
    try {
      // 0. Default Codex policy (inherit="all"): NO peer-auth file created on disk, NO -c set override.
      fs.writeFileSync(path.join(codexHome, 'config.toml'), '', 'utf8');
      mgr.spawn({ taskId: 't-default', projectId: 'p1', agent: 'codex', cwd: tmp, prompt: 'hi' });
      expect(extractAuthFile(spawns[0].args)).toBe('');
      expect(fs.existsSync(path.join(tmp, 'peer-auth'))).toBe(false);
      // Mixed-case outer WORKBENCH_PEER_AUTH_FILE is stripped.
      expect(Object.keys(spawns[0].env).some(k => k.toLowerCase() === 'workbench_peer_auth_file')).toBe(false);

      // 1. Authorized Codex session under inherit="core": creates unpredictable random peer-<32hex>.json, never leaks token in argv.
      fs.writeFileSync(path.join(codexHome, 'config.toml'), '[shell_environment_policy]\ninherit = "core"\n', 'utf8');
      const s1 = mgr.spawn({ taskId: 't-cx1', projectId: 'p1', agent: 'codex', cwd: tmp, prompt: 'hi' });
      const rec1 = spawns[1];
      const file1 = extractAuthFile(rec1.args);
      expect(path.basename(file1)).toMatch(/^peer-[0-9a-f]{32}\.json$/);
      expect(file1).not.toContain(s1.id);
      expect(fs.existsSync(file1)).toBe(true);
      if (process.platform !== 'win32') {
        expect(fs.statSync(path.dirname(file1)).mode & 0o777).toBe(0o700);
        expect(fs.statSync(file1).mode & 0o777).toBe(0o600);
      }
      const parsed1 = JSON.parse(fs.readFileSync(file1, 'utf8'));
      expect(parsed1).toEqual({ version: 1, pid: process.pid, port: 47911, token: rec1.env.WORKBENCH_PEER_TOKEN, sessionId: s1.id });
      expect(rec1.args.join(' ')).not.toContain(rec1.env.WORKBENCH_PEER_TOKEN);

      // PID-safe orphan pruning: keeps live session's file AND keeps file owned by another alive PID (process.ppid), removes dead-PID orphan!
      const deadOrphan = path.join(tmp, 'peer-auth', 'peer-dead0000000000000000000000000001.json');
      const otherAlive = path.join(tmp, 'peer-auth', 'peer-live0000000000000000000000000002.json');
      fs.writeFileSync(deadOrphan, JSON.stringify({ version: 1, pid: 999999, port: 1, token: 'a'.repeat(64), sessionId: 'dead' }), 'utf8');
      fs.writeFileSync(otherAlive, JSON.stringify({ version: 1, pid: process.ppid, port: 2, token: 'b'.repeat(64), sessionId: 'other-live' }), 'utf8');
      expect(mgr.pruneStalePeerAuthFiles()).toBe(1);
      expect(fs.existsSync(deadOrphan)).toBe(false);
      expect(fs.existsSync(otherAlive)).toBe(true);
      expect(fs.existsSync(file1)).toBe(true);
      fs.rmSync(otherAlive, { force: true });

      // Exiting the session immediately removes the peer-auth file and invalidates the peer token.
      rec1.emitExit({ exitCode: 0 });
      expect(fs.existsSync(file1)).toBe(false);
      expect(mgr.resolvePeerToken(rec1.env.WORKBENCH_PEER_TOKEN)).toBeUndefined();

      // 2. Removing/dropping a live session also removes the peer-auth file.
      const s2 = mgr.spawn({ taskId: 't-cx2', projectId: 'p1', agent: 'codex', cwd: tmp, prompt: 'hi', resume: 'native-1' });
      const file2 = extractAuthFile(spawns[2].args);
      expect(fs.existsSync(file2)).toBe(true);
      await mgr.remove(s2.id);
      expect(fs.existsSync(file2)).toBe(false);

      // 3. Room bot (disablePeerToken: true) MUST NOT get a peer-auth file or -c set override, and strips mixed-case peer env.
      mgr.spawn({ taskId: 't-bot', projectId: 'p1', agent: 'codex', cwd: tmp, prompt: '', disablePeerToken: true });
      const recBot = spawns[3];
      expect(extractAuthFile(recBot.args)).toBe('');
      expect(recBot.env.WORKBENCH_PEER_TOKEN).toBeUndefined();
      expect(Object.keys(recBot.env).some(k => k.toLowerCase() === 'workbench_peer_auth_file')).toBe(false);

      // 4. Non-codex session (claude) does NOT create a peer-auth file and strips outer WORKBENCH_PEER_AUTH_FILE.
      mgr.spawn({ taskId: 't-cl', projectId: 'p1', agent: 'claude', cwd: tmp, prompt: '' });
      expect(Object.keys(spawns[4].env).some(k => k.toLowerCase() === 'workbench_peer_auth_file')).toBe(false);

      // 5. Explicit strict Codex policy (inline table inherit="none") is respected: no file, no -c override.
      fs.writeFileSync(path.join(codexHome, 'config.toml'), 'shell_environment_policy = { inherit = "none" }\n', 'utf8');
      mgr.spawn({ taskId: 't-strict', projectId: 'p1', agent: 'codex', cwd: tmp, prompt: '' });
      expect(extractAuthFile(spawns[5].args)).toBe('');

      // 6. Failed pty.spawn cleans up the newly created peer-auth file immediately.
      fs.writeFileSync(path.join(codexHome, 'config.toml'), '[shell_environment_policy]\ninherit = "core"\n', 'utf8');
      shouldThrow = true;
      expect(() => mgr.spawn({ taskId: 't-fail', projectId: 'p1', agent: 'codex', cwd: tmp, prompt: '' })).toThrow('boom-spawn');
      shouldThrow = false;
      const leftover = fs.existsSync(path.join(tmp, 'peer-auth')) ? fs.readdirSync(path.join(tmp, 'peer-auth')) : [];
      expect(leftover).toEqual([]);
    } finally {
      for (const r of spawns) r.emitExit({ exitCode: 0 });
      await mgr.killAll();
      spawnSpy.mockRestore();
      if (prevHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prevHome;
      if (prevOuterAuthFile === undefined) delete process.env.WorkBench_Peer_Auth_File; else process.env.WorkBench_Peer_Auth_File = prevOuterAuthFile;
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  it('recovers needs_you -> working after mid-turn PermissionRequest/AskUserQuestion via PostToolUse, PTY output (keyboard & mouse), and compact while rejecting Esc-to-cancel and post-Stop late hooks', async () => {
    expect(hasMidTurnResumeOutput('claude', '\x1b]0;◐ Claude Code\x07')).toBe(true);
    expect(hasMidTurnResumeOutput('claude', '  ⏵⏵ bypass permissions on · esc to interrupt')).toBe(true);
    expect(hasMidTurnResumeOutput('claude', '✶ Shenaniganing… (6s · ↓ 633 tokens · thinking)')).toBe(true);
    expect(hasMidTurnResumeOutput('claude', '* Precipitating…')).toBe(true);
    expect(hasMidTurnResumeOutput('codex', '⠋ Thinking…')).toBe(true);
    // Open AskUserQuestion footer (`Esc to cancel`) and idle Claude title MUST NOT trigger resume!
    expect(hasMidTurnResumeOutput('claude', 'Enter to select · ↑/↓ to navigate · Esc to cancel')).toBe(false);
    expect(hasMidTurnResumeOutput('claude', '\x1b]0;✳ Claude Code\x07')).toBe(false);
    expect(hasMidTurnResumeOutput('claude', '* normal markdown bullet with reading...')).toBe(false);
    expect(hasMidTurnResumeOutput('claude', '  ⎿  · 第 2 条…')).toBe(false);

    vi.useFakeTimers();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-prompt-resume-'));
    const writes: { at: number; data: string }[] = [];
    let dataCb: (d: string) => void = () => {};
    let exitCb: (e: { exitCode: number }) => void = () => {};
    vi.spyOn(pty, 'spawn').mockImplementation((() => ({
      pid: 9301, cols: 120, rows: 40, process: 'claude', handleFlowControl: false,
      onData: (cb: (d: string) => void) => { dataCb = cb; return { dispose() {} }; },
      onExit: (cb: (e: { exitCode: number }) => void) => { exitCb = cb; return { dispose() {} }; },
      write: (d: string) => { writes.push({ at: Date.now(), data: d }); },
      resize() {}, kill() { exitCb({ exitCode: 0 }); },
      pause() {}, resume() {}, clear() {},
    })) as typeof pty.spawn);

    const mgr = new SessionManager({ stateDir: tmp, port: 47912, token: 't' });
    const readEvents = () =>
      fs.existsSync(path.join(tmp, 'events.jsonl'))
        ? fs.readFileSync(path.join(tmp, 'events.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as Record<string, unknown>)
        : [];
    try {
      const s = mgr.spawn({ taskId: 't-resume', projectId: 'p1', agent: 'claude', cwd: tmp, prompt: '' });
      const statusOf = () => mgr.list().find(x => x.id === s.id)?.status;
      mgr.hook({ sessionId: s.id, agent: 'claude', event: 'UserPromptSubmit', at: Date.now(), payload: { session_id: 'cl-r1' } });
      expect(statusOf()).toBe('working');

      // 1. AskUserQuestion PermissionRequest + Notification -> stays needs_you; late pre-input PTY spinner ignored;
      //    PostToolUse immediately restores working and clears questionWaiting.
      mgr.hook({ sessionId: s.id, agent: 'claude', event: 'PermissionRequest', at: Date.now(), payload: { session_id: 'cl-r1', tool_name: 'AskUserQuestion' } });
      mgr.hook({ sessionId: s.id, agent: 'claude', event: 'Notification', at: Date.now(), payload: { session_id: 'cl-r1', notification_type: 'permission_prompt' } });
      expect(statusOf()).toBe('needs_you');
      dataCb('\x1b]0;◐ Claude Code\x07'); // pre-input late flush must NOT falsely resume
      expect(statusOf()).toBe('needs_you');
      mgr.hook({ sessionId: s.id, agent: 'claude', event: 'PostToolUse', at: Date.now(), payload: { session_id: 'cl-r1', tool_name: 'AskUserQuestion' } });
      expect(statusOf()).toBe('working');
      expect(readEvents().some(e => e.kind === 'prompt-resumed' && e.source === 'hook')).toBe(true);

      // 2. Late PostToolUse after Stop MUST NOT flip finished session back to working.
      mgr.hook({ sessionId: s.id, agent: 'claude', event: 'Stop', at: Date.now(), payload: { session_id: 'cl-r1' } });
      expect(statusOf()).toBe('needs_you');
      mgr.hook({ sessionId: s.id, agent: 'claude', event: 'PostToolUse', at: Date.now(), payload: { session_id: 'cl-r1', tool_name: 'AskUserQuestion' } });
      expect(statusOf()).toBe('needs_you');
      // Manual compact after Stop also stays needs_you.
      mgr.hook({ sessionId: s.id, agent: 'claude', event: 'SessionStart', at: Date.now(), payload: { session_id: 'cl-r1', source: 'compact' } });
      expect(statusOf()).toBe('needs_you');

      // 3. Terminal keyboard answer on PermissionRequest without PostToolUse hook:
      //    open-picker redraw (`Esc to cancel`) stays needs_you; active-turn PTY output resumes working!
      mgr.hook({ sessionId: s.id, agent: 'claude', event: 'UserPromptSubmit', at: Date.now(), payload: { session_id: 'cl-r1' } });
      mgr.hook({ sessionId: s.id, agent: 'claude', event: 'PermissionRequest', at: Date.now(), payload: { session_id: 'cl-r1', tool_name: 'AskUserQuestion' } });
      expect(statusOf()).toBe('needs_you');
      mgr.input(s.id, '\x1b[B');
      dataCb('Enter to select · ↑/↓ to navigate · Esc to cancel\r\n');
      expect(statusOf()).toBe('needs_you');
      mgr.input(s.id, '\r');
      dataCb('\x1b]0;');
      expect(statusOf()).toBe('needs_you');
      dataCb('◑ Claude Code\x07');
      expect(statusOf()).toBe('working');
      expect(readEvents().some(e => e.kind === 'prompt-resumed' && e.source === 'pty')).toBe(true);

      // 4. Native Terminal SGR mouse click on fullscreen AskUserQuestion also arms PTY resume.
      mgr.hook({ sessionId: s.id, agent: 'claude', event: 'PermissionRequest', at: Date.now(), payload: { session_id: 'cl-r1', tool_name: 'AskUserQuestion' } });
      expect(statusOf()).toBe('needs_you');
      mgr.input(s.id, '\x1b[<0;12;20M');
      dataCb('✶ Shenaniganing… (1s · thinking)\r\n');
      expect(statusOf()).toBe('working');

      // 5. Mid-turn compact fallback while waiting on PermissionRequest recovers needs_you -> working.
      mgr.hook({ sessionId: s.id, agent: 'claude', event: 'PermissionRequest', at: Date.now(), payload: { session_id: 'cl-r1', tool_name: 'AskUserQuestion' } });
      expect(statusOf()).toBe('needs_you');
      mgr.hook({ sessionId: s.id, agent: 'claude', event: 'SessionStart', at: Date.now(), payload: { session_id: 'cl-r1', source: 'compact' } });
      expect(statusOf()).toBe('working');
      expect(readEvents().some(e => e.kind === 'prompt-resumed' && e.source === 'compact')).toBe(true);

      // 6. interactiveInput uses 28ms between arrows and 60ms settle gap before Enter, and logs without leaking write-in text.
      mgr.hook({ sessionId: s.id, agent: 'claude', event: 'PermissionRequest', at: Date.now(), payload: { session_id: 'cl-r1', tool_name: 'AskUserQuestion' } });
      writes.length = 0;
      let doneRes: unknown = null;
      expect(mgr.interactiveInput(s.id, { keys: ['down', 'down', 'enter'] }, r => { doneRes = r; })).toBe(true);
      await vi.advanceTimersByTimeAsync(200);
      expect(doneRes).toEqual({ ok: true });
      expect(writes.map(w => w.data)).toEqual(['\x1b[B', '\x1b[B', '\r']);
      expect(writes[1].at - writes[0].at).toBe(28);
      expect(writes[2].at - writes[1].at).toBe(60);
      const navLog = readEvents().filter(e => e.kind === 'interactive-input').at(-1);
      expect(navLog).toMatchObject({ ok: true, keys: ['down', 'down', 'enter'], hasText: false, submit: false });

      // Write-in interactiveInput must NOT include raw secret text in logs.
      const secretText = 'SECRET_WRITEIN_PAYLOAD_991';
      expect(mgr.interactiveInput(s.id, { text: secretText, submit: true })).toBe(true);
      await vi.advanceTimersByTimeAsync(2000);
      const textLog = readEvents().filter(e => e.kind === 'interactive-input').at(-1);
      expect(textLog).toMatchObject({ ok: true, hasText: true, submit: true });
      expect(JSON.stringify(textLog)).not.toContain(secretText);
    } finally {
      const closing = mgr.killAll();
      await vi.advanceTimersByTimeAsync(15_000);
      await closing;
      vi.useRealTimers();
      vi.restoreAllMocks();
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  it('holds agy deferred launch prompt behind launchGate (no -i), isolates same-second logs, respects startupBlocked & timeouts, and self-heals zero-hook turns via statusline', async () => {
    vi.useFakeTimers();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-agy-gate-'));
    const prevAgyDir = process.env.AGY_CONFIG_DIR;
    const fakeAgyCfg = path.join(tmp, 'agy-cfg');
    process.env.AGY_CONFIG_DIR = fakeAgyCfg;

    interface SpawnRec {
      args: string[];
      logFile: string;
      writes: string[];
      dataCb: (d: string) => void;
      exitCb: (e: { exitCode: number }) => void;
    }
    const spawns: SpawnRec[] = [];
    vi.spyOn(pty, 'spawn').mockImplementation(((_file: string, rawArgs: string[] | string) => {
      const args = Array.isArray(rawArgs) ? rawArgs : [];
      const logIdx = args.indexOf('--log-file');
      const rec: SpawnRec = {
        args,
        logFile: logIdx >= 0 ? args[logIdx + 1] : '',
        writes: [],
        dataCb: () => {},
        exitCb: () => {},
      };
      spawns.push(rec);
      return {
        pid: 61000 + spawns.length,
        cols: 120,
        rows: 36,
        process: 'agy',
        handleFlowControl: false,
        onData: (cb: (d: string) => void) => { rec.dataCb = cb; return { dispose() {} }; },
        onExit: (cb: (e: { exitCode: number }) => void) => { rec.exitCb = cb; return { dispose() {} }; },
        write: (d: string) => { rec.writes.push(d); },
        resize() {},
        kill() { rec.exitCb({ exitCode: 0 }); },
        pause() {},
        resume() {},
        clear() {},
      };
    }) as typeof pty.spawn);

    const mgr = new SessionManager({
      port: 47899,
      token: 't',
      stateDir: tmp,
      conptyChunking: true,
      agyLaunchGateTimeoutMs: 6_000,
      agyIdleFallbackMs: 1_000,
    });
    const syntheticStops: Array<{ sessionId: string; reply: string; turnSeq: number }> = [];
    mgr.setOnSyntheticStop(ev => syntheticStops.push({ sessionId: ev.sessionId, reply: ev.reply, turnSeq: ev.turnSeq }));

    const drawIdle = (rec: SpawnRec) => {
      rec.dataCb('\x1b[?1049h\x1b[?2004h\x1b[32;1H──────────────────────────────────────────\x1b[33;1H> \x1b[34;1H──────────────────────────────────────────');
    };

    try {
      // 1. Two concurrent same-second agy launches with initial prompts: NO `-i`, unique `--log-file`, 4s quiet stays `starting`.
      const prompt1 = '/review 第一行中文说明\n第二行详细要求';
      const s1 = mgr.spawn({ taskId: 't1', projectId: 'p1', agent: 'agy', cwd: tmp, prompt: prompt1 });
      const s2 = mgr.spawn({ taskId: 't2', projectId: 'p1', agent: 'agy', cwd: tmp, prompt: '第二任务' });
      const r1 = spawns[0];
      const r2 = spawns[1];
      expect(r1.args).not.toContain('-i');
      expect(r2.args).not.toContain('-i');
      expect(r1.logFile).toBeTruthy();
      expect(r2.logFile).toBeTruthy();
      expect(r1.logFile).not.toBe(r2.logFile);

      drawIdle(r1);
      drawIdle(r2);
      await vi.advanceTimersByTimeAsync(4_500);
      // Must NOT flip to needs_you at 4s quiet and must NOT paste early.
      expect(mgr.list().find(x => x.id === s1.id)?.status).toBe('starting');
      expect(mgr.list().find(x => x.id === s2.id)?.status).toBe('starting');
      expect(r1.writes).toEqual([]);
      expect(r2.writes).toEqual([]);

      // Writing `Experiments refreshed after login` to r1's log releases ONLY s1, preserving multiline & leading `/` via bracketed paste.
      fs.writeFileSync(r1.logFile, 'I1222 17:55:07.722050 262 experiment_manager.go:118] Experiments refreshed after login\n');
      await vi.advanceTimersByTimeAsync(700);
      expect(r1.writes.join('')).toContain(`\x1b[200~${prompt1}\x1b[201~`);
      expect(r1.writes.at(-1)).toBe('\r');
      expect(r2.writes).toEqual([]); // s2 remains gated!

      // First PreInvocation on s1 must NOT be treated as userTurn (initialPromptPending was armed at launch delivery).
      const pre1 = mgr.hook({
        sessionId: s1.id,
        agent: 'agy',
        event: 'PreInvocation',
        at: Date.now(),
        payload: { conversationId: '11111111-1111-4111-8111-111111111111', workspacePaths: [tmp, path.join(tmp, 'agy-hooks')] },
      });
      expect(pre1).toMatchObject({ userTurn: false });

      // s2 hits hard timeout (no quota, no exp) -> fails closed without pasting and sets turnError.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(r2.writes).toEqual([]);
      expect(mgr.list().find(x => x.id === s2.id)?.status).toBe('needs_you');
      expect(mgr.list().find(x => x.id === s2.id)?.turnError?.message).toContain('启动超时');

      // 2. Trust folder (`startupBlocked`) during gate: must NOT paste into trust dialog; delivers once trust clears.
      const s3 = mgr.spawn({ taskId: 't3', projectId: 'p1', agent: 'agy', cwd: tmp, prompt: '信任后执行的任务' });
      const r3 = spawns[2];
      r3.dataCb('Do you trust the files in this folder? (y/n)');
      fs.writeFileSync(r3.logFile, 'Experiments refreshed after login\n');
      await vi.advanceTimersByTimeAsync(4_500);
      expect(r3.writes).toEqual([]);
      expect(mgr.list().find(x => x.id === s3.id)?.blocked).toBe('startup');

      // 3. Zero-hook session self-heals nativeSessionId + transcriptPath via statusline, guards against active subagents,
      //    fires synthetic Stop once, and ignores a late real Stop hook (idempotency).
      const convZero = '22222222-2222-4222-8222-222222222222';
      const tpDir = path.join(fakeAgyCfg, 'brain', convZero, '.system_generated', 'logs');
      fs.mkdirSync(tpDir, { recursive: true });
      const tpFile = path.join(tpDir, 'transcript.jsonl');
      const s4 = mgr.spawn({ taskId: 't4', projectId: 'p1', agent: 'agy', cwd: tmp, prompt: '零钩子兜底任务' });
      const r4 = spawns[3];
      drawIdle(r4);
      // Open gate via timeout-fallback (quota seen + idle TUI, without log marker)
      mgr.hook({ sessionId: s4.id, agent: 'agy', event: 'RateLimits', at: Date.now(), payload: { quota: { 'gemini-5h': { remaining_fraction: 0.95 } } } });
      await vi.advanceTimersByTimeAsync(6_500);
      expect(r4.writes.join('')).toContain('零钩子兜底任务');

      // Write transcript user input + working statusline (NO lifecycle hooks!)
      fs.writeFileSync(tpFile, JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n零钩子兜底任务\n</USER_REQUEST>' }) + '\n');
      mgr.hook({
        sessionId: s4.id,
        agent: 'agy',
        event: 'RateLimits',
        at: Date.now(),
        payload: { conversation_id: convZero, agent_state: 'working', quota: { 'gemini-5h': { remaining_fraction: 0.94 } } },
      });
      const bound4 = mgr.list().find(x => x.id === s4.id)!;
      expect(bound4.nativeSessionId).toBe(convZero);
      expect(bound4.transcriptPath).toBe(tpFile);
      expect(bound4.status).toBe('working');

      // Idle while subagents_active=1 -> must NOT settle yet.
      fs.appendFileSync(tpFile, JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'VERDICT: PASS\n兜底成功' }) + '\n');
      mgr.hook({
        sessionId: s4.id,
        agent: 'agy',
        event: 'RateLimits',
        at: Date.now(),
        payload: { conversation_id: convZero, agent_state: 'idle', subagents_active: 1 },
      });
      await vi.advanceTimersByTimeAsync(1_500);
      expect(syntheticStops).toHaveLength(0);

      // Clean idle (subagents_active=0) -> settles after 1s stability window.
      mgr.hook({
        sessionId: s4.id,
        agent: 'agy',
        event: 'RateLimits',
        at: Date.now(),
        payload: { conversation_id: convZero, agent_state: 'idle', subagents_active: 0, tool_confirmation_pending: false, task_count: 0 },
      });
      await vi.advanceTimersByTimeAsync(1_200);
      expect(syntheticStops).toHaveLength(1);
      expect(syntheticStops[0]).toMatchObject({ sessionId: s4.id, reply: 'VERDICT: PASS\n兜底成功' });
      expect(mgr.list().find(x => x.id === s4.id)?.status).toBe('needs_you');

      // Late real Stop hook for the same turn MUST return alreadySettled: true so http.ts won't duplicate cards/relay.
      const lateStop = mgr.hook({
        sessionId: s4.id,
        agent: 'agy',
        event: 'Stop',
        at: Date.now(),
        payload: { conversationId: convZero, transcriptPath: tpFile, fullyIdle: true },
      });
      expect(lateStop).toMatchObject({ alreadySettled: true });
    } finally {
      const closing = mgr.killAll();
      await vi.advanceTimersByTimeAsync(15_000);
      await closing;
      if (prevAgyDir === undefined) delete process.env.AGY_CONFIG_DIR;
      else process.env.AGY_CONFIG_DIR = prevAgyDir;
      vi.useRealTimers();
      vi.restoreAllMocks();
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  it('HTTP end-to-end: zero-hook delegated agy child recovers Dialog conversation, settles via synthetic Stop once, and strips NUL in PreInvocation lastPrompt comparison', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-agy-e2e-'));
    const projDir = path.join(tmp, 'proj');
    const fakeAgyCfg = path.join(tmp, 'agy-cfg');
    fs.mkdirSync(projDir, { recursive: true });
    const prevAgyDir = process.env.AGY_CONFIG_DIR;
    process.env.AGY_CONFIG_DIR = fakeAgyCfg;

    const spawns: Array<{ args: string[]; env?: Record<string, string>; dataCb: (d: string) => void; exitCb: (e: { exitCode: number }) => void; writes: string[] }> = [];
    const spawnSpy = vi.spyOn(pty, 'spawn').mockImplementation(((_file: string, rawArgs: string[] | string, opts: pty.IPtyForkOptions | pty.IWindowsPtyForkOptions) => {
      const rec = {
        args: Array.isArray(rawArgs) ? rawArgs : [],
        env: opts?.env as Record<string, string> | undefined,
        dataCb: (_d: string) => {},
        exitCb: (_e: { exitCode: number }) => {},
        writes: [] as string[],
      };
      spawns.push(rec);
      return {
        pid: 62000 + spawns.length,
        cols: 120,
        rows: 36,
        process: 'agy',
        handleFlowControl: false,
        onData: (cb: (d: string) => void) => { rec.dataCb = cb; return { dispose() {} }; },
        onExit: (cb: (e: { exitCode: number }) => void) => { rec.exitCb = cb; return { dispose() {} }; },
        write: (d: string) => { rec.writes.push(d); },
        resize() {},
        kill() { rec.exitCb({ exitCode: 0 }); },
        pause() {},
        resume() {},
        clear() {},
      };
    }) as typeof pty.spawn);

    const store = createFileStore(path.join(tmp, 'state.json'));
    const token = 'tok-agy-e2e';
    const net = await import('node:net');
    const port = await new Promise<number>((resolve, reject) => {
      const srv = net.createServer();
      srv.listen(0, '127.0.0.1', () => {
        const p = (srv.address() as AddressInfo).port;
        srv.close(err => (err ? reject(err) : resolve(p)));
      });
    });
    const sessions = new SessionManager({ port, token, stateDir: tmp, agyLaunchGateTimeoutMs: 500, agyIdleFallbackMs: 80 });
    const usage = createUsage({
      stateDir: tmp,
      source: {
        sessions: () => sessions.list(),
        tasks: () => store.tasks(),
        projects: () => store.projects(),
      },
    });
    const app = createApp({ port, token, stateDir: tmp, store, sessions, usage });
    await new Promise<void>(r => app.server.listen(port, '127.0.0.1', r));
    const base = `http://127.0.0.1:${port}`;
    const api = async (method: string, url: string, body?: unknown, auth?: string) => {
      const res = await fetch(`${base}${url}`, {
        method,
        headers: {
          ...(auth ? { authorization: `Bearer ${auth}` } : {}),
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, json: res.status === 204 ? null : await res.json() };
    };

    try {
      const proj = (await api('POST', '/api/projects', { name: 'Demo', path: projDir })).json;
      const parent = (await api('POST', '/api/tasks', { projectId: proj.id, agent: 'codex', title: '主任务', prompt: '' })).json;
      const parentToken = spawns[0].env!.WORKBENCH_PEER_TOKEN;

      // Delegate to agy child
      const deleg = (await api('POST', '/api/peer/delegate', {
        agent: 'agy',
        review: true,
        title: '评审-Gemini',
        note: '请只读评审音频方案',
      }, parentToken)).json;
      const childTaskId = deleg.task.id as string;
      const childSid = store.getTask(childTaskId)!.sessionId!;
      const childSpawn = spawns[1];
      const childLogIdx = childSpawn.args.indexOf('--log-file');
      expect(childLogIdx).toBeGreaterThanOrEqual(0);
      expect(childSpawn.args).not.toContain('-i');

      // Open gate by writing experiment marker + idle TUI
      childSpawn.dataCb('\x1b[?1049h\x1b[?2004h\x1b[32;1H──────────────────────────────────────────\x1b[33;1H> \x1b[34;1H──────────────────────────────────────────');
      fs.writeFileSync(childSpawn.args[childLogIdx + 1], 'Experiments refreshed after login\n');
      await new Promise(r => setTimeout(r, 350));
      expect(childSpawn.writes.join('')).toContain('请只读评审音频方案');

      // Simulate ZERO lifecycle hooks: only statusline + transcript on disk.
      const convId = '33333333-3333-4333-8333-333333333333';
      const tpDir = path.join(fakeAgyCfg, 'brain', convId, '.system_generated', 'logs');
      fs.mkdirSync(tpDir, { recursive: true });
      const tpFile = path.join(tpDir, 'transcript.jsonl');
      const fullPrompt = store.getTask(childTaskId)!.prompt;
      fs.writeFileSync(tpFile, [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: `<USER_REQUEST>\n${fullPrompt}\n</USER_REQUEST>` }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'VERDICT: PASS\n零钩子场景也完整回传' }),
      ].join('\n') + '\n');

      const h1 = await api('POST', '/hook', {
        sessionId: childSid,
        agent: 'agy',
        event: 'RateLimits',
        at: Date.now(),
        payload: { conversation_id: convId, agent_state: 'working', quota: { 'gemini-5h': { remaining_fraction: 0.9 } } },
      }, token);
      expect(h1.status).toBe(204);
      const boundChild = sessions.list().find(x => x.id === childSid);
      expect(boundChild?.nativeSessionId).toBe(convId);
      expect(boundChild?.transcriptPath).toBe(tpFile);

      // Dialog conversation builder immediately sees the assistant reply (no longer stuck on prompt-only).
      const convRes = buildTaskConversation({
        task: store.getTask(childTaskId)!,
        session: boundChild,
        cards: store.cards(),
        activity: null,
      });
      expect(convRes.items.some(it => it.kind === 'assistant' && it.text.includes('零钩子场景也完整回传'))).toBe(true);

      // Transition statusline to clean idle -> synthetic Stop fires once -> review + 1 result card.
      await api('POST', '/hook', {
        sessionId: childSid,
        agent: 'agy',
        event: 'RateLimits',
        at: Date.now(),
        payload: { conversation_id: convId, agent_state: 'idle', tool_confirmation_pending: false, subagents_active: 0, task_count: 0 },
      }, token);
      await new Promise(r => setTimeout(r, 250));
      expect(store.getTask(childTaskId)?.phase).toBe('review');
      expect(store.cards().filter(c => c.taskId === childTaskId && c.kind === 'result')).toHaveLength(1);

      // Late real Stop hook must NOT create a second result card.
      await api('POST', '/hook', {
        sessionId: childSid,
        agent: 'agy',
        event: 'Stop',
        at: Date.now(),
        payload: { conversationId: convId, transcriptPath: tpFile, fullyIdle: true },
      }, token);
      expect(store.cards().filter(c => c.taskId === childTaskId && c.kind === 'result')).toHaveLength(1);

      // NUL-polluted PreInvocation.lastUserInput must NOT overwrite delegated task's brief lastPrompt.
      const beforeLastPrompt = store.getTask(childTaskId)!.lastPrompt;
      await api('POST', '/hook', {
        sessionId: childSid,
        agent: 'agy',
        event: 'PreInvocation',
        at: Date.now(),
        payload: { conversationId: convId, lastUserInput: fullPrompt.slice(0, 10) + '\u0000' + fullPrompt.slice(10) },
      }, token);
      expect(store.getTask(childTaskId)!.lastPrompt).toBe(beforeLastPrompt);
    } finally {
      await sessions.killAll();
      await app.mobile?.close();
      await new Promise<void>(r => app.server.close(() => r()));
      spawnSpy.mockRestore();
      if (prevAgyDir === undefined) delete process.env.AGY_CONFIG_DIR;
      else process.env.AGY_CONFIG_DIR = prevAgyDir;
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 15_000);

  it('guards agy edge cases: marginal timeout grace, trust pause/resume without early race, prompt echoing Trust text, dropQueued cancel, fallback failure recovery, resume offset anchor, foreign conv idle, stale working after Stop, and Turn A late Stop during Turn B', async () => {
    vi.useFakeTimers();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-agy-edge-'));
    const prevAgyDir = process.env.AGY_CONFIG_DIR;
    const fakeAgyCfg = path.join(tmp, 'agy-cfg');
    process.env.AGY_CONFIG_DIR = fakeAgyCfg;

    interface SpawnRec {
      args: string[];
      logFile: string;
      writes: string[];
      dataCb: (d: string) => void;
      exitCb: (e: { exitCode: number }) => void;
    }
    const spawns: SpawnRec[] = [];
    vi.spyOn(pty, 'spawn').mockImplementation(((_file: string, rawArgs: string[] | string) => {
      const args = Array.isArray(rawArgs) ? rawArgs : [];
      const logIdx = args.indexOf('--log-file');
      const rec: SpawnRec = {
        args,
        logFile: logIdx >= 0 ? args[logIdx + 1] : '',
        writes: [],
        dataCb: () => {},
        exitCb: () => {},
      };
      spawns.push(rec);
      return {
        pid: 63000 + spawns.length,
        cols: 120,
        rows: 36,
        process: 'agy',
        handleFlowControl: false,
        onData: (cb: (d: string) => void) => { rec.dataCb = cb; return { dispose() {} }; },
        onExit: (cb: (e: { exitCode: number }) => void) => { rec.exitCb = cb; return { dispose() {} }; },
        write: (d: string) => { rec.writes.push(d); },
        resize() {},
        kill() { rec.exitCb({ exitCode: 0 }); },
        pause() {},
        resume() {},
        clear() {},
      };
    }) as typeof pty.spawn);

    const mgr = new SessionManager({
      port: 47899,
      token: 't',
      stateDir: tmp,
      conptyChunking: true,
      agyLaunchGateTimeoutMs: 3_000,
      agyIdleFallbackMs: 600,
    });
    const synthStops: Array<{ sessionId: string; reply: string; systemInjected?: boolean }> = [];
    const synthFails: Array<{ sessionId: string; message: string }> = [];
    mgr.setOnSyntheticStop(ev => synthStops.push({ sessionId: ev.sessionId, reply: ev.reply, systemInjected: ev.systemInjected }));
    mgr.setOnSyntheticFailure(ev => synthFails.push({ sessionId: ev.sessionId, message: ev.message }));

    const drawIdle = (rec: SpawnRec) => {
      rec.dataCb('\x1b[?1049h\x1b[?2004h\x1b[32;1H──────────────────────────────────────────\x1b[33;1H> \x1b[34;1H──────────────────────────────────────────');
    };

    try {
      // Edge 1: Marginal timeout — quota arrives at 2.7s (grace 750ms extends past 3s); exp at 3.2s MUST still deliver!
      const sMarg = mgr.spawn({ taskId: 'tm', projectId: 'p1', agent: 'agy', cwd: tmp, prompt: '临界超时不丢消息' });
      const rMarg = spawns[0];
      drawIdle(rMarg);
      await vi.advanceTimersByTimeAsync(2_700);
      mgr.hook({ sessionId: sMarg.id, agent: 'agy', event: 'RateLimits', at: Date.now(), payload: { quota: { 'gemini-5h': { remaining_fraction: 0.9 } } } });
      await vi.advanceTimersByTimeAsync(450); // t=3.15s: past 3s timeout, inside quota grace -> NOT dropped!
      expect(rMarg.writes).toEqual([]);
      expect(synthFails.filter(f => f.sessionId === sMarg.id)).toHaveLength(0);
      fs.writeFileSync(rMarg.logFile, 'Experiments refreshed after login\n');
      await vi.advanceTimersByTimeAsync(600);
      expect(rMarg.writes.join('')).toContain('临界超时不丢消息');

      // Edge 2: Trust folder pauses gate (and timeout clock); after user accepts trust, still waits for expReady before delivering,
      // AND echoing "Trust this project" inside launch prompt never re-triggers startupBlocked.
      const sTrust = mgr.spawn({ taskId: 'tt', projectId: 'p1', agent: 'agy', cwd: tmp, prompt: '请检查 Trust this project 逻辑' });
      const rTrust = spawns[1];
      rTrust.dataCb('Do you trust the files in this folder? (y/n)');
      await vi.advanceTimersByTimeAsync(5_000); // > 3s timeout while blocked: must NOT timeout or paste!
      expect(rTrust.writes).toEqual([]);
      expect(mgr.list().find(x => x.id === sTrust.id)?.blocked).toBe('startup');
      // User approves trust via Enter -> startupBlocked clears, TUI draws idle, but exp not refreshed yet -> still gated!
      mgr.input(sTrust.id, '\r');
      drawIdle(rTrust);
      await vi.advanceTimersByTimeAsync(600);
      expect(rTrust.writes).toEqual(['\r']); // only user's Enter, launch prompt NOT pasted early!
      // Now exp refreshes -> launch prompt delivers and echoing "Trust this project" does NOT trigger startupBlocked!
      fs.writeFileSync(rTrust.logFile, 'Experiments refreshed after login\n');
      await vi.advanceTimersByTimeAsync(700);
      expect(rTrust.writes.join('')).toContain('请检查 Trust this project 逻辑');
      rTrust.dataCb('请检查 Trust this project 逻辑');
      expect(mgr.list().find(x => x.id === sTrust.id)?.blocked).toBeUndefined();

      // Edge 3: dropQueued during gate cancels pendingPrompt completely (room panic-stop).
      const sCancel = mgr.spawn({ taskId: 'tc', projectId: 'p1', agent: 'agy', cwd: tmp, prompt: '将被急停取消' });
      const rCancel = spawns[2];
      drawIdle(rCancel);
      mgr.dropQueued(sCancel.id);
      fs.writeFileSync(rCancel.logFile, 'Experiments refreshed after login\n');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(rCancel.writes).toEqual([]);

      // Edge 4: Zero-hook fallback ERROR_MESSAGE -> does NOT wedge in `working`; clears initialPromptPending, fires onSyntheticFailure,
      // transitions to needs_you, and allows next queued message to drain!
      const convErr = '44444444-4444-4444-8444-444444444444';
      const errDir = path.join(fakeAgyCfg, 'brain', convErr, '.system_generated', 'logs');
      fs.mkdirSync(errDir, { recursive: true });
      const errTp = path.join(errDir, 'transcript.jsonl');
      const sErr = mgr.spawn({ taskId: 'te', projectId: 'p1', agent: 'agy', cwd: tmp, prompt: '出错的零钩子任务' });
      const rErr = spawns[3];
      drawIdle(rErr);
      fs.writeFileSync(rErr.logFile, 'Experiments refreshed after login\n');
      await vi.advanceTimersByTimeAsync(700);
      fs.writeFileSync(errTp, [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '出错的零钩子任务' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'ERROR_MESSAGE', status: 'DONE', error: 'HTTP 429' }),
      ].join('\n') + '\n');
      mgr.hook({ sessionId: sErr.id, agent: 'agy', event: 'RateLimits', at: Date.now(), payload: { conversation_id: convErr, agent_state: 'working' } });
      expect(mgr.list().find(x => x.id === sErr.id)?.status).toBe('working');
      // Foreign conversation_id idle must NOT trigger sErr's fallback timer!
      mgr.hook({ sessionId: sErr.id, agent: 'agy', event: 'RateLimits', at: Date.now(), payload: { conversation_id: '99999999-9999-4999-8999-999999999999', agent_state: 'idle' } });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(mgr.list().find(x => x.id === sErr.id)?.status).toBe('working');
      // Matching convErr idle -> hits ERROR_MESSAGE -> settles as failure immediately (no retries), moves to needs_you, notifies failure, unblocks queue!
      mgr.hook({ sessionId: sErr.id, agent: 'agy', event: 'RateLimits', at: Date.now(), payload: { conversation_id: convErr, agent_state: 'idle' } });
      await vi.advanceTimersByTimeAsync(800);
      expect(mgr.list().find(x => x.id === sErr.id)?.status).toBe('needs_you');
      expect(synthFails.some(f => f.sessionId === sErr.id)).toBe(true);
      rErr.writes.length = 0;
      mgr.enqueue(sErr.id, '重试下一轮', { system: true });
      await vi.advanceTimersByTimeAsync(2_500);
      expect(rErr.writes.join('')).toContain('重试下一轮');

      // Edge 5: Resumed session anchors agyLastSettledBytes to prior EOF — working->idle without new USER_INPUT NEVER bleeds Turn 1 reply!
      const convRes = '55555555-5555-4555-8555-555555555555';
      const resDir = path.join(fakeAgyCfg, 'brain', convRes, '.system_generated', 'logs');
      fs.mkdirSync(resDir, { recursive: true });
      const resTp = path.join(resDir, 'transcript.jsonl');
      fs.writeFileSync(resTp, [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '历史轮输入' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '历史旧回复绝对不能串读' }),
      ].join('\n') + '\n');
      const sRes = mgr.spawn({ taskId: 'tr', projectId: 'p1', agent: 'agy', cwd: tmp, prompt: '', resume: convRes });
      mgr.hook({ sessionId: sRes.id, agent: 'agy', event: 'RateLimits', at: Date.now(), payload: { conversation_id: convRes, agent_state: 'working' } });
      mgr.hook({ sessionId: sRes.id, agent: 'agy', event: 'RateLimits', at: Date.now(), payload: { conversation_id: convRes, agent_state: 'idle' } });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(synthStops.filter(st => st.sessionId === sRes.id)).toHaveLength(0);

      // Edge 6: Healthy hooked session — out-of-order `working` RateLimits arriving after real Stop MUST NOT spawn ghost turn or turnError!
      const convOk = '66666666-6666-4666-8666-666666666666';
      const sOk = mgr.spawn({ taskId: 'tok', projectId: 'p1', agent: 'agy', cwd: tmp, prompt: '' });
      const rOk = spawns[5];
      drawIdle(rOk);
      const tPre = Date.now();
      mgr.hook({ sessionId: sOk.id, agent: 'agy', event: 'PreInvocation', at: tPre, payload: { conversationId: convOk, lastUserInput: '正常轮', workspacePaths: [tmp, path.join(tmp, 'agy-hooks')] } });
      const tStop = tPre + 500;
      mgr.hook({ sessionId: sOk.id, agent: 'agy', event: 'Stop', at: tStop, payload: { conversationId: convOk, lastUserInput: '正常轮', fullyIdle: true } });
      // Out-of-order working statusline emitted 100ms BEFORE Stop arrives AFTER Stop:
      mgr.hook({ sessionId: sOk.id, agent: 'agy', event: 'RateLimits', at: tStop - 100, payload: { conversation_id: convOk, agent_state: 'working' } });
      mgr.hook({ sessionId: sOk.id, agent: 'agy', event: 'RateLimits', at: tStop + 100, payload: { conversation_id: convOk, agent_state: 'idle' } });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(mgr.list().find(x => x.id === sOk.id)?.turnError).toBeUndefined();
      expect(synthFails.filter(f => f.sessionId === sOk.id)).toHaveLength(0);

      // Edge 7: Turn A settled synthetically, Turn B starts, then Turn A's late real Stop arrives -> MUST NOT settle Turn B!
      const convAB = '77777777-7777-4777-8777-777777777777';
      const abDir = path.join(fakeAgyCfg, 'brain', convAB, '.system_generated', 'logs');
      fs.mkdirSync(abDir, { recursive: true });
      const abTp = path.join(abDir, 'transcript.jsonl');
      const sAB = mgr.spawn({ taskId: 'tab', projectId: 'p1', agent: 'agy', cwd: tmp, prompt: '回合A问题' });
      const rAB = spawns[6];
      drawIdle(rAB);
      fs.writeFileSync(rAB.logFile, 'Experiments refreshed after login\n');
      await vi.advanceTimersByTimeAsync(700);
      fs.writeFileSync(abTp, [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '回合A问题' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '回合A答复' }),
      ].join('\n') + '\n');
      // Only SessionStart arrives (no PreInvocation/Stop) -> must NOT disable statusline fallback!
      mgr.hook({ sessionId: sAB.id, agent: 'agy', event: 'SessionStart', at: Date.now(), payload: { conversationId: convAB, transcriptPath: abTp, workspacePaths: [tmp, path.join(tmp, 'agy-hooks')] } });
      mgr.hook({ sessionId: sAB.id, agent: 'agy', event: 'RateLimits', at: Date.now(), payload: { conversation_id: convAB, agent_state: 'working' } });
      mgr.hook({ sessionId: sAB.id, agent: 'agy', event: 'RateLimits', at: Date.now(), payload: { conversation_id: convAB, agent_state: 'idle' } });
      await vi.advanceTimersByTimeAsync(800);
      expect(synthStops.filter(st => st.sessionId === sAB.id)).toHaveLength(1);
      // Now Turn B is enqueued & delivered (system: true) and ALREADY receives PreInvocation!
      mgr.enqueue(sAB.id, '回合B问题', { system: true });
      await vi.advanceTimersByTimeAsync(2_200);
      mgr.hook({
        sessionId: sAB.id,
        agent: 'agy',
        event: 'PreInvocation',
        at: Date.now(),
        payload: { conversationId: convAB, transcriptPath: abTp, lastUserInput: '回合B问题' },
      });
      expect(mgr.list().find(x => x.id === sAB.id)?.status).toBe('working');
      // Turn A's late real Stop arrives while Turn B is working (even after Turn B PreInvocation!): MUST be rejected as alreadySettled without touching Turn B!
      const lateA = mgr.hook({
        sessionId: sAB.id,
        agent: 'agy',
        event: 'Stop',
        at: Date.now(),
        payload: { conversationId: convAB, transcriptPath: abTp, lastUserInput: '回合A问题', fullyIdle: true },
      });
      expect(lateA).toMatchObject({ alreadySettled: true });
      expect(mgr.list().find(x => x.id === sAB.id)?.status).toBe('working');

      // Edge 8: SessionStart-only manual turn (no PreInvocation/Stop) still settles via fallback, advances agyLastStopAt
      // so stale working RateLimits never re-open it, and consumes systemInjectedPending on synthetic failure!
      const convMan = '88888888-8888-4888-8888-888888888888';
      const manDir = path.join(fakeAgyCfg, 'brain', convMan, '.system_generated', 'logs');
      fs.mkdirSync(manDir, { recursive: true });
      const manTp = path.join(manDir, 'transcript.jsonl');
      const sMan = mgr.spawn({ taskId: 'tman', projectId: 'p1', agent: 'agy', cwd: tmp, prompt: '' });
      const rMan = spawns[7];
      drawIdle(rMan);
      fs.writeFileSync(manTp, [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '手输测试' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '手输回复' }),
      ].join('\n') + '\n');
      mgr.hook({ sessionId: sMan.id, agent: 'agy', event: 'SessionStart', at: Date.now(), payload: { conversationId: convMan, transcriptPath: manTp, workspacePaths: [tmp, path.join(tmp, 'agy-hooks')] } });
      const tWorkMan = Date.now();
      mgr.hook({ sessionId: sMan.id, agent: 'agy', event: 'RateLimits', at: tWorkMan, payload: { conversation_id: convMan, agent_state: 'working' } });
      mgr.hook({ sessionId: sMan.id, agent: 'agy', event: 'RateLimits', at: tWorkMan + 50, payload: { conversation_id: convMan, agent_state: 'idle' } });
      await vi.advanceTimersByTimeAsync(800);
      expect(synthStops.filter(st => st.sessionId === sMan.id)).toHaveLength(1);
      // Stale working emitted BEFORE synthetic Stop must NOT re-open the settled turn:
      mgr.hook({ sessionId: sMan.id, agent: 'agy', event: 'RateLimits', at: tWorkMan + 100, payload: { conversation_id: convMan, agent_state: 'working' } });
      expect(mgr.list().find(x => x.id === sMan.id)?.status).toBe('needs_you');
      // System-injected turn ending in synthetic failure must consume systemInjectedPending so next manual turn is userTurn: true!
      mgr.enqueue(sMan.id, '系统消息失败', { system: true });
      await vi.advanceTimersByTimeAsync(2_200);
      fs.appendFileSync(manTp, JSON.stringify({ step_index: 2, source: 'MODEL', type: 'ERROR_MESSAGE', status: 'DONE', error: 'err' }) + '\n');
      mgr.hook({ sessionId: sMan.id, agent: 'agy', event: 'RateLimits', at: Date.now(), payload: { conversation_id: convMan, agent_state: 'working' } });
      mgr.hook({ sessionId: sMan.id, agent: 'agy', event: 'RateLimits', at: Date.now() + 10, payload: { conversation_id: convMan, agent_state: 'idle' } });
      await vi.advanceTimersByTimeAsync(800);
      const nextManual = mgr.hook({ sessionId: sMan.id, agent: 'agy', event: 'PreInvocation', at: Date.now(), payload: { conversationId: convMan, lastUserInput: '手动新问题' } });
      expect(nextManual).toEqual({ userTurn: true });
    } finally {
      const closing = mgr.killAll();
      await vi.advanceTimersByTimeAsync(15_000);
      await closing;
      if (prevAgyDir === undefined) delete process.env.AGY_CONFIG_DIR;
      else process.env.AGY_CONFIG_DIR = prevAgyDir;
      vi.useRealTimers();
      vi.restoreAllMocks();
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });
});
