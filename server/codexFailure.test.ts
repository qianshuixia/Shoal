import fs from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import pty from 'node-pty';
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
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-cxfail-'));
    const stateDir = path.join(root, 'state');
    const projDir = path.join(root, 'proj');
    fs.mkdirSync(stateDir);
    fs.mkdirSync(projDir);
    writeHookFiles(stateDir);
    const envs: Array<Record<string, string>> = [];
    vi.spyOn(pty, 'spawn').mockImplementation(((_f: string, _a: string[] | string, o: { env: Record<string, string> }) => {
      envs.push(o.env);
      let exit = (_e: { exitCode: number }) => {};
      return {
        pid: 71000 + envs.length, cols: 120, rows: 36, process: 'codex', handleFlowControl: false,
        onData: () => ({ dispose() {} }),
        onExit: (cb: typeof exit) => { exit = cb; return { dispose() {} }; },
        write() {}, resize() {}, kill() { exit({ exitCode: 0 }); }, pause() {}, resume() {}, clear() {},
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
    const sessions = new SessionManager({ port, token, stateDir, codexFailurePollMs: POLL_MS });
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

    try {
      const proj = await post('/api/projects', { name: 'p', path: projDir });
      const parent = await post('/api/tasks', { projectId: proj.id, agent: 'claude', title: '主任务', prompt: '' });
      const { task: child } = await post('/api/peer/delegate', { agent: 'codex', review: true, title: '评审', note: '请评审' }, envs[0].WORKBENCH_PEER_TOKEN);
      const sid = store.getTask(child.id)!.sessionId!;
      const session = () => sessions.list().find(s => s.id === sid)!;
      const notices = () => store.cards().filter(c => c.taskId === parent.task.id && c.meta?.delegation === 'failed');
      const results = () => store.cards().filter(c => c.taskId === child.id && c.kind === 'result');

      const native = '01a2a5bf-af16-7bd3-b999-000000000001';
      const transcript = path.join(root, 'rollout.jsonl');
      const hook = (event: string, payload: Record<string, unknown> = {}) => post('/hook', {
        sessionId: sid, agent: 'codex', event, at: Date.now(),
        payload: { session_id: native, transcript_path: transcript, ...payload },
      }, token);
      const append = (text: string) => fs.appendFileSync(transcript, text);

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
      await sessions.killAll();
      await app.mobile?.close();
      await new Promise<void>(r => app.server.close(() => r()));
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 20_000);
});
