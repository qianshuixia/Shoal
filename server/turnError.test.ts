import fs from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import pty from 'node-pty';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { classifyTurnError, extractHookTurnError } from '../shared/turnError.ts';
import { writeHookFiles } from './agents.ts';
import { createApp } from './http.ts';
import { SessionManager } from './sessions.ts';
import { createFileStore } from './store.ts';
import { createUsage } from './usage.ts';

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = (srv.address() as AddressInfo).port;
      srv.close(err => (err ? reject(err) : resolve(p)));
    });
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('turnError classification & hook extraction', () => {
  it('classifies agy network EOF retry messages and extracts attempt count', () => {
    const parsed = classifyTurnError(
      'API error (attempt 8): request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": Post "https://oauth2.googleapis.com/token": EOF',
    );
    expect(parsed.severity).toBe('error');
    expect(parsed.summary).toBe('网络连接异常，请求失败');
    expect(parsed.attempt).toBe(8);
    expect(parsed.detail).toContain('oauth2.googleapis.com/token');
  });

  it('extracts error from agy Stop hook with error + terminationReason ERROR and ignores normal Stop', () => {
    expect(extractHookTurnError('Stop', { fullyIdle: true, terminationReason: 'COMPLETED' })).toBeNull();
    expect(extractHookTurnError('Stop', { fullyIdle: true, terminationReason: 'NO_TOOL_CALL' })).toBeNull();
    const canceled = extractHookTurnError('Stop', { fullyIdle: false, error: '', terminationReason: 'USER_CANCELED' }, 5678);
    expect(canceled).toEqual({
      kind: 'interrupted',
      message: '本轮任务已中断',
      at: 5678,
    });
    expect(extractHookTurnError('Stop', { error: '', terminationReason: 'USER_CANCELLED' }, 5679)?.kind).toBe('interrupted');
    expect(extractHookTurnError('Stop', { error: '', terminationReason: 'USER_ABORTED' }, 5680)?.kind).toBe('interrupted');
    const err = extractHookTurnError('Stop', {
      error: 'generating and executing: request failed: Post "https://oauth2.googleapis.com/token": EOF',
      terminationReason: 'ERROR',
    }, 1234);
    expect(err).toMatchObject({
      kind: 'error',
      message: '网络连接异常，请求失败',
      at: 1234,
    });
    expect(err?.detail).toContain('EOF');
  });

  it('keeps task active (not 待验收), records session.turnError on error Stop, and clears it on next turn', async () => {
    process.env.WORKBENCH_FAKE_AGENT = '1';
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-turnerr-'));
    const stateDir = path.join(rootDir, 'state');
    const projDir = path.join(rootDir, 'proj');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(projDir, { recursive: true });
    writeHookFiles(stateDir);

    vi.spyOn(pty, 'spawn').mockImplementation((() => ({
      pid: 9999,
      cols: 120,
      rows: 36,
      process: 'fake',
      handleFlowControl: false,
      onData: () => ({ dispose() {} }),
      onExit: () => ({ dispose() {} }),
      write() {},
      resize() {},
      kill() {},
      pause() {},
      resume() {},
      clear() {},
    })) as unknown as typeof pty.spawn);

    const freePort = await getFreePort();
    const token = 'test-turn-err-token';
    const store = createFileStore(path.join(stateDir, 'state.json'));
    const sessions = new SessionManager({ port: freePort, token, stateDir });
    const usage = createUsage({ stateDir, source: store });
    const app = createApp({ port: freePort, token, store, sessions, stateDir, usage });
    await new Promise<void>(resolve => app.server.listen(freePort, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${freePort}`;

    try {
      const pRes = await fetch(`${base}/api/projects`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'p', path: projDir }),
      });
      const proj = await pRes.json() as { id: string };

      const tRes = await fetch(`${base}/api/tasks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ projectId: proj.id, agent: 'fake', prompt: '执行任务' }),
      });
      const created = await tRes.json() as { task: { id: string }; session: { id: string } };

      const hook = (event: string, payload: Record<string, unknown>) =>
        fetch(`${base}/hook`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body: JSON.stringify({ sessionId: created.session.id, agent: 'fake', event, at: Date.now(), payload }),
        });

      await hook('UserPromptSubmit', { prompt: '执行任务' });
      await hook('Stop', {
        error: 'generating and executing: request failed: Post "https://oauth2.googleapis.com/token": EOF',
        terminationReason: 'ERROR',
      });

      const taskAfterErr = store.getTask(created.task.id);
      const sessAfterErr = sessions.list().find(s => s.id === created.session.id);
      expect(taskAfterErr?.phase).toBe('active');
      expect(store.cards().filter(c => c.taskId === created.task.id && c.kind === 'result')).toHaveLength(0);
      expect(sessAfterErr?.status).toBe('needs_you');
      expect(sessAfterErr?.turnError).toMatchObject({
        kind: 'error',
        message: '网络连接异常，请求失败',
      });

      // Next turn clears turnError; Ctrl+C marks interrupted; normal Stop transitions to review as expected.
      await hook('UserPromptSubmit', { prompt: '继续' });
      expect(sessions.list().find(s => s.id === created.session.id)?.turnError).toBeUndefined();

      sessions.input(created.session.id, '\x03');
      expect(sessions.list().find(s => s.id === created.session.id)?.turnError).toMatchObject({
        kind: 'interrupted',
        message: '已手动中断当前任务',
      });

      await hook('UserPromptSubmit', { prompt: '再试一次' });
      expect(sessions.list().find(s => s.id === created.session.id)?.turnError).toBeUndefined();

      await hook('Stop', { last_assistant_message: '全部完成。' });
      expect(store.getTask(created.task.id)?.phase).toBe('review');
      expect(sessions.list().find(s => s.id === created.session.id)?.turnError).toBeUndefined();
    } finally {
      await sessions.killAll();
      await new Promise<void>(resolve => app.server.close(() => resolve()));
      app.wss.close();
      fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }, 20_000);
});
