import fs from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import pty from 'node-pty';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionInfo } from '../shared/protocol.ts';
import { codexTurnFailure } from '../shared/turnError.ts';
import { createActivityTracker } from './activity.ts';
import { writeHookFiles } from './agents.ts';
import { createApp } from './http.ts';
import { SessionManager } from './sessions.ts';
import { createFileStore } from './store.ts';
import { parseStreamBlocks } from './stream.ts';
import { createUsage } from './usage.ts';

const POLL_MS = 40;
const REFUSED = 'This content was flagged for possible policy reasons.';
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const line = (type: string, payload: Record<string, unknown>) =>
  JSON.stringify({ timestamp: '2026-12-24T01:52:20Z', type, payload }) + '\n';
// Shapes copied from real Codex transcripts.
const taskComplete = (turnId: string, error?: Record<string, unknown>) => line('event_msg', {
  type: 'task_complete', turn_id: turnId, last_agent_message: error ? null : '完成', ...(error && { error }), started_at: 1, completed_at: 2,
});
const refused = { message: REFUSED, codex_error_info: 'invalid_prompt' };
const forbidden = { message: 'unexpected status 403 Forbidden', codex_error_info: { http_connection_failed: { http_status_code: 403 } } };

afterEach(() => { vi.restoreAllMocks(); });

async function startApp(pollMs: number) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-cxfail-'));
  const stateDir = path.join(root, 'state');
  const projDir = path.join(root, 'proj');
  fs.mkdirSync(stateDir);
  fs.mkdirSync(projDir);
  writeHookFiles(stateDir);
  const envs: Array<Record<string, string>> = [];
  const written: Array<{ sessionId: string; data: string }> = [];
  vi.spyOn(pty, 'spawn').mockImplementation(((_f: string, _a: string[] | string, o: { env: Record<string, string> }) => {
    envs.push(o.env);
    let exit = (_e: { exitCode: number }) => {};
    return {
      pid: 71000 + envs.length, cols: 120, rows: 36, process: 'codex', handleFlowControl: false,
      onData: () => ({ dispose() {} }),
      onExit: (cb: typeof exit) => { exit = cb; return { dispose() {} }; },
      write(data: string) { written.push({ sessionId: o.env.WORKBENCH_SESSION_ID, data }); }, resize() {}, kill() { exit({ exitCode: 0 }); }, pause() {}, resume() {}, clear() {},
    };
  }) as unknown as typeof pty.spawn);

  const port = await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = (srv.address() as AddressInfo).port;
      srv.close(e => (e ? reject(e) : resolve(p)));
    });
  });
  const token = 'tok-cxfail';
  const store = createFileStore(path.join(stateDir, 'state.json'));
  const sessions = new SessionManager({ port, token, stateDir, codexFailurePollMs: pollMs });
  const app = createApp({ port, token, stateDir, store, sessions, usage: createUsage({ stateDir, source: store }) });
  await new Promise<void>(r => app.server.listen(port, '127.0.0.1', r));
  const post = async (url: string, body: unknown, auth?: string) => {
    const res = await fetch(`http://127.0.0.1:${port}${url}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(auth && { authorization: `Bearer ${auth}` }) },
      body: JSON.stringify(body),
    });
    expect(res.status, url).toBeLessThan(300);
    return res.status === 204 ? null : res.json();
  };

  const proj = await post('/api/projects', { name: 'p', path: projDir });
  const close = async () => {
    await sessions.killAll();
    await app.mobile?.close();
    await new Promise<void>(r => app.server.close(() => r()));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  };
  return { root, port, token, envs, written, store, sessions, post, proj, close };
}

async function delegatedReviewer(pollMs: number) {
  const { root, port, token, envs, store, sessions, post, proj, close } = await startApp(pollMs);
  const parent = await post('/api/tasks', { projectId: proj.id, agent: 'codex', title: '主任务', prompt: '' });
  const { task: child } = await post('/api/peer/delegate', { agent: 'codex', review: true, title: '评审', note: '请评审' }, envs[0].WORKBENCH_PEER_TOKEN);
  const sid = store.getTask(child.id)!.sessionId!;
  const session = () => sessions.list().find(s => s.id === sid)!;
  const notices = () => store.cards().filter(c => c.taskId === parent.task.id && c.meta?.delegation === 'failed');
  const parentQueued = () => sessions.list().find(s => s.id === store.getTask(parent.task.id)!.sessionId)?.queued ?? 0;
  const results = () => store.cards().filter(c => c.taskId === child.id && c.kind === 'result');

  const native = '01a2a5bf-af16-7bd3-b999-000000000001';
  const transcript = path.join(root, 'rollout.jsonl');
  const hook = (event: string, payload: Record<string, unknown> = {}) => post('/hook', {
    sessionId: sid, agent: 'codex', event, at: Date.now(),
    payload: { session_id: native, transcript_path: transcript, ...payload },
  }, token);
  const append = (text: string) => fs.appendFileSync(transcript, text);
  const activity = async () => (await (await fetch(`http://127.0.0.1:${port}/api/state`)).json()).activity?.[sid];
  return { root, sessions, session, notices, parentQueued, results, hook, append, activity, close };
}

describe('failed Codex turns', () => {
  it('reads the failure of a task_complete record and ignores turns that ended normally', () => {
    expect(codexTurnFailure({ type: 'task_complete', error: refused })).toEqual({ message: REFUSED, limit: false });
    expect(codexTurnFailure({ type: 'task_complete', error: forbidden })?.message).toContain('403');
    expect(codexTurnFailure({ type: 'task_complete', error: { message: 'Stopped.', codex_error_info: 'usage_limit_exceeded' } })?.limit).toBe(true);
    expect(codexTurnFailure({ type: 'task_complete', error: { codex_error_info: 'other' } })?.message).toBe('other');
    expect(codexTurnFailure({ type: 'task_complete', last_agent_message: 'ok' })).toBeNull();
    expect(codexTurnFailure({ type: 'task_complete', error: null })).toBeNull();
    expect(codexTurnFailure({ type: 'task_started', error: refused })).toBeNull();
  });

  it('shows the error in the conversation and the activity line', () => {
    const user = line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '评审' }] });
    const blocks = parseStreamBlocks('codex', user + taskComplete('t1', refused), 'cx');
    expect(blocks.map(b => b.kind)).toEqual(['user', 'error']);
    expect(blocks[1]).toMatchObject({ severity: 'error', summary: REFUSED });
    expect(parseStreamBlocks('codex', user + taskComplete('t1'), 'cx').map(b => b.kind)).toEqual(['user']);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-cxfail-act-'));
    try {
      const file = path.join(dir, 'rollout.jsonl');
      fs.writeFileSync(file, '');
      const s: SessionInfo = { id: 's', taskId: 't', agent: 'codex', status: 'working', statusSince: 1000, startedAt: 1000, exitCode: null, nativeSessionId: null, transcriptPath: file, cols: 80, rows: 24 };
      const tracker = createActivityTracker({ sessions: () => [s], onUpdate: () => {}, now: () => 2000 });
      tracker.onSessionChange(s);
      fs.appendFileSync(file, taskComplete('t1', refused));
      tracker.tick();
      expect(tracker.get('s')).toMatchObject({ phase: 'error', summary: REFUSED });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ends the turn, tells the delegating task once, and leaves other turns alone', async () => {
    const { session, notices, results, hook, append, close } = await delegatedReviewer(POLL_MS);
    try {
      // A failure of another turn does not end this one.
      append(taskComplete('turn-0', refused));
      await hook('SessionStart', { source: 'startup' });
      await hook('UserPromptSubmit', { turn_id: 'turn-1', prompt: '请评审' });
      append(taskComplete('turn-0', refused));
      await sleep(POLL_MS * 5);
      expect(session().status).toBe('working');
      expect(notices()).toHaveLength(0);

      // This turn fails and Codex sends no Stop.
      append(taskComplete('turn-1', refused));
      await vi.waitFor(() => expect(session().status).toBe('needs_you'), { timeout: 3000 });
      expect(session().turnError).toMatchObject({ kind: 'error', message: REFUSED });
      expect(notices()).toHaveLength(1);
      expect(notices()[0].body).toContain(REFUSED);
      expect(results()).toHaveLength(0);

      // A late Stop for the failed turn must not end the next one.
      await hook('UserPromptSubmit', { turn_id: 'turn-2', prompt: '重试' });
      await hook('Stop', { turn_id: 'turn-1', last_assistant_message: null });
      expect(session().status).toBe('working');
      expect(session().turnError).toBeUndefined();
      expect(results()).toHaveLength(0);

      // A normal turn ends through its own Stop only.
      append(taskComplete('turn-2'));
      await sleep(POLL_MS * 4);
      expect(session().status).toBe('working');
      await hook('Stop', { turn_id: 'turn-2', last_assistant_message: 'VERDICT: PASS' });
      expect(results()).toHaveLength(1);

      // Stop arrives although the record has an error: it wins, nothing is reported twice.
      await hook('UserPromptSubmit', { turn_id: 'turn-3', prompt: '再来' });
      await hook('Stop', { turn_id: 'turn-3', last_assistant_message: '部分结论' });
      append(taskComplete('turn-3', forbidden));
      await sleep(POLL_MS * 5);
      expect(session().turnError).toBeUndefined();
      expect(notices()).toHaveLength(1);
    } finally {
      await close();
    }
  }, 20_000);

  // The poll never fires here, so every failure below is found by the hook that moves the session on.
  it('settles a failed turn before the next one starts and never lets it touch that one', async () => {
    const { session, notices, parentQueued, results, hook, append, activity, close } = await delegatedReviewer(60_000);
    try {
      await hook('SessionStart', { source: 'startup' });
      await hook('UserPromptSubmit', { turn_id: 'a', prompt: '请评审' });
      append(taskComplete('a', refused));
      await hook('UserPromptSubmit', { turn_id: 'b', prompt: '重试' });
      expect(notices()).toHaveLength(1);
      expect(session()).toMatchObject({ status: 'working' });
      expect(session().turnError).toBeUndefined();
      expect(parentQueued()).toBe(0); // a retry withdraws the undelivered notice, as after a real StopFailure

      append(taskComplete('b', refused));
      await hook('UserPromptSubmit', { turn_id: 'c', prompt: '再试' });
      expect(notices()).toHaveLength(2); // and the retry's own failure is reported again
      expect(await activity()).toBeTruthy();
      // Both earlier turns are remembered, not only the last one.
      for (const turn_id of ['a', 'b']) await hook('Stop', { turn_id, last_assistant_message: null });
      expect(session().status).toBe('working');
      expect(results()).toHaveLength(0);
      expect(await activity()).toBeTruthy();

      await hook('Stop', { turn_id: 'c', last_assistant_message: 'VERDICT: PASS' });
      expect(session().status).toBe('needs_you');
      expect(results()).toHaveLength(1);
      expect(parentQueued()).toBe(1); // the parent still gets the outcome of the last turn
    } finally {
      await close();
    }
  }, 20_000);

  it('finds a failure written before the prompt hook, and lets a Stop win until it is settled', async () => {
    const { sessions, session, notices, results, hook, append, close } = await delegatedReviewer(400);
    const pending = () => (sessions as unknown as { live: Map<string, { codexTurn: { failure: unknown } | null }> }).live.get(session().id)!.codexTurn;
    try {
      await hook('SessionStart', { source: 'startup' });
      append(line('response_item', { filler: '长'.repeat(40_000) }) + taskComplete('a', refused));
      await hook('UserPromptSubmit', { turn_id: 'a', prompt: '请评审' });
      await vi.waitFor(() => expect(pending()?.failure).toBeTruthy(), { timeout: 3000, interval: 10 });
      await hook('Stop', { turn_id: 'a', last_assistant_message: '部分结论' });
      expect(pending()).toBeNull();
      await sleep(900);
      expect(session().turnError).toBeUndefined();
      expect(notices()).toHaveLength(0);
      expect(results()).toHaveLength(1);

      append(taskComplete('b', refused));
      await hook('UserPromptSubmit', { turn_id: 'b', prompt: '再来' });
      await vi.waitFor(() => expect(session().status).toBe('needs_you'), { timeout: 3000 });
      expect(notices()).toHaveLength(1);
    } finally {
      await close();
    }
  }, 20_000);

  it('keeps the watch of an old conversation away from the one that replaced it', async () => {
    const { root, session, notices, hook, append, close } = await delegatedReviewer(POLL_MS);
    const next = { session_id: '01a2a5bf-af16-7bd3-b999-000000000002', transcript_path: path.join(root, 'next.jsonl') };
    try {
      await hook('SessionStart', { source: 'startup' });
      await hook('UserPromptSubmit', { turn_id: 'a', prompt: '请评审' });
      await hook('SessionStart', { source: 'compact' }); // same conversation: still watched
      await hook('SessionStart', { source: 'resume', ...next });
      await hook('UserPromptSubmit', { turn_id: 'b', prompt: '继续', ...next });
      append(taskComplete('a', refused));
      await sleep(POLL_MS * 5);
      expect(session()).toMatchObject({ status: 'working', nativeSessionId: next.session_id });
      expect(session().turnError).toBeUndefined();
      expect(notices()).toHaveLength(0);

      fs.appendFileSync(next.transcript_path, taskComplete('b', refused));
      await vi.waitFor(() => expect(session().status).toBe('needs_you'), { timeout: 3000 });
      expect(notices()).toHaveLength(1);
    } finally {
      await close();
    }
  }, 20_000);

  it('reports a failure found while switching conversations under the old one', async () => {
    const { root, session, notices, hook, append, close } = await delegatedReviewer(60_000);
    try {
      await hook('SessionStart', { source: 'startup' });
      await hook('UserPromptSubmit', { turn_id: 'a', prompt: '请评审' });
      append(taskComplete('a', refused));
      await hook('SessionStart', { source: 'clear', session_id: '01a2a5bf-af16-7bd3-b999-000000000003', transcript_path: path.join(root, 'next.jsonl') });
      expect(session().status).toBe('needs_you');
      expect(notices()).toHaveLength(1);
      await hook('UserPromptSubmit', { turn_id: 'b', prompt: '新对话', session_id: '01a2a5bf-af16-7bd3-b999-000000000003', transcript_path: path.join(root, 'next.jsonl') });
      expect(session().status).toBe('working');
      expect(session().turnError).toBeUndefined();
    } finally {
      await close();
    }
  }, 20_000);

  it('waits for a retry the user is typing, and settles once the terminal is quiet', async () => {
    const { sessions, session, notices, hook, append, close } = await delegatedReviewer(POLL_MS);
    try {
      await hook('SessionStart', { source: 'startup' });
      await hook('UserPromptSubmit', { turn_id: 'a', prompt: '请评审' });
      sessions.input(session().id, 'x');
      append(taskComplete('a', refused));
      await sleep(POLL_MS * 8);
      expect(session().status).toBe('working');
      expect(notices()).toHaveLength(0);
      (sessions as unknown as { live: Map<string, { lastInputAt: number }> }).live.get(session().id)!.lastInputAt -= 5000;
      await vi.waitFor(() => expect(session().status).toBe('needs_you'), { timeout: 3000 });
      expect(notices()).toHaveLength(1);
    } finally {
      await close();
    }
  }, 20_000);

  it.each([
    ['its prompt hook', 60_000],
    ['the poll', 100],
  ])('keeps the repo write lock with a room member that retries, when %s comes first', async (_first, pollMs) => {
    const { root, port, token, written, sessions, post, proj, close } = await startApp(pollMs);
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin: `http://127.0.0.1:${port}` });
    try {
      await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
      const role = (name: string) => post('/api/roles', { name, agent: 'codex', systemPrompt: '写代码' });
      const [first, second] = [await role('w1'), await role('w2')];
      const { id: roomId } = await post('/api/rooms', { projectId: proj.id, roleIds: [first.id, second.id] });
      const room = async () => (await fetch(`http://127.0.0.1:${port}/api/rooms/${roomId}`)).json();
      const say = (roleId: string) => post(`/api/rooms/${roomId}/messages`, { content: '改一下', explicitRoleIds: [roleId] });

      await say(first.id);
      await vi.waitFor(async () => expect((await room()).members[first.id].sessionId).toBeTruthy(), { timeout: 3000 });
      const sid = (await room()).members[first.id].sessionId as string;
      const transcript = path.join(root, 'member.jsonl');
      const hook = (event: string, payload: Record<string, unknown> = {}) => post('/hook', {
        sessionId: sid, agent: 'codex', event, at: Date.now(),
        payload: { session_id: '01a2a5bf-af16-7bd3-b999-000000000004', transcript_path: transcript, ...payload },
      }, token);
      const typed = async (text: string) => {
        ws.send(JSON.stringify({ t: 'in', id: sid, d: text }));
        await sleep(80);
        return written.some(w => w.sessionId === sid && w.data.includes(text));
      };
      await hook('SessionStart', { source: 'startup' });
      await hook('UserPromptSubmit', { turn_id: 'a', prompt: '改一下' });
      await say(second.id);
      expect((await room()).writeLock.roleId).toBe(first.id);

      // The member still holds the lock, so a retry typed into its terminal goes through and runs under that lock.
      fs.appendFileSync(transcript, taskComplete('a', refused));
      expect(await typed('retry-1\r')).toBe(true);
      await sleep(500);
      await hook('UserPromptSubmit', { turn_id: 'b', prompt: 'retry-1' });
      await sleep(200);
      expect(sessions.list().find(s => s.id === sid)!.status).toBe('working');
      expect((await room()).writeLock.roleId).toBe(first.id);
      expect((await room()).members[first.id].status).toBe('working');
      expect((await room()).members[second.id].sessionId).toBeFalsy();

      // The lock moves on when that turn ends, and from then on the terminal takes no more input.
      await hook('Stop', { turn_id: 'b', last_assistant_message: '改好了' });
      await vi.waitFor(async () => expect((await room()).writeLock?.roleId).toBe(second.id), { timeout: 3000 });
      expect((await room()).members[second.id].sessionId).toBeTruthy();
      expect(await typed('retry-2')).toBe(false);
    } finally {
      ws.close();
      await close();
    }
  }, 20_000);
});
