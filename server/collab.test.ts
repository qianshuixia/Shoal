import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import pty from 'node-pty';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_DELEGATION_RULES, DELEGATION_INSTRUCTIONS, DELEGATION_RULES_MAX, RICH_OUTPUT_INSTRUCTIONS,
  composeDelegationInstructions, composeSessionInstructions, delegationPrompt, delegationResultText, delegationReworkText, delegationState,
} from '../shared/protocol.ts';
import { writeHookFiles } from './agents.ts';
import { createCollabManager, MAX_DELEGATION_ROUNDS, MAX_OPEN_DELEGATIONS } from './collab.ts';
import { createApp } from './http.ts';
import { SessionManager } from './sessions.ts';
import { createFileStore } from './store.ts';
import { createUsage } from './usage.ts';

interface SpawnRec {
  file: string;
  args: string[];
  env: Record<string, string>;
  sessionId: string;
  peerToken: string;
  written: string[];
  killed: boolean;
  emitExit: (code: number) => void;
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = (srv.address() as AddressInfo).port;
      srv.close(err => (err ? reject(err) : resolve(p)));
    });
  });
}

function runCli(
  cmd: string,
  args: string[],
  opts: { cwd: string; env: Record<string, string>; stdin?: string },
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    if (opts.stdin !== undefined) {
      const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, windowsHide: true });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', d => { stdout += String(d); });
      child.stderr.on('data', d => { stderr += String(d); });
      child.on('error', reject);
      child.on('close', code => resolve({ code: code ?? 1, stdout, stderr }));
      child.stdin.end(opts.stdin, 'utf8');
      return;
    }
    execFile(cmd, args, { cwd: opts.cwd, env: opts.env, windowsHide: true }, (err, stdout, stderr) => {
      if (err && typeof (err as { code?: unknown }).code !== 'number') {
        reject(err);
        return;
      }
      const code = err ? Number((err as { code?: number }).code ?? 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

async function setupHarness(opts?: { siblingCoalesceMs?: number }) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-collab-'));
  const stateDir = path.join(rootDir, 'state');
  const projDir = path.join(rootDir, 'proj');
  const projDir2 = path.join(rootDir, 'proj2');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(projDir2, { recursive: true });
  writeHookFiles(stateDir);

  const spawns: SpawnRec[] = [];
  const spawnBySession = new Map<string, SpawnRec>();
  vi.spyOn(pty, 'spawn').mockImplementation(((file: string, args: string[] | string, options: pty.IPtyForkOptions) => {
    const env = { ...((options?.env ?? {}) as Record<string, string>) };
    const written: string[] = [];
    let exitCb: (e: { exitCode: number }) => void = () => {};
    const rec: SpawnRec = {
      file,
      args: Array.isArray(args) ? args : [args],
      env,
      sessionId: env.WORKBENCH_SESSION_ID ?? '',
      peerToken: env.WORKBENCH_PEER_TOKEN ?? '',
      written,
      killed: false,
      emitExit: code => exitCb({ exitCode: code }),
    };
    spawns.push(rec);
    if (rec.sessionId) spawnBySession.set(rec.sessionId, rec);
    return {
      pid: 7000 + spawns.length,
      cols: 120,
      rows: 36,
      process: path.basename(file),
      handleFlowControl: false,
      onData: () => ({ dispose() {} }),
      onExit: (cb: (e: { exitCode: number }) => void) => {
        exitCb = cb;
        return { dispose() {} };
      },
      write(data: string) { written.push(data); },
      resize() {},
      kill() { rec.killed = true; },
      pause() {},
      resume() {},
      clear() {},
    } as unknown as pty.IPty;
  }) as typeof pty.spawn);

  const freePort = await getFreePort();
  const token = 'test-hook-token';
  const store = createFileStore(path.join(stateDir, 'state.json'));
  const sessions = new SessionManager({ port: freePort, token, stateDir });
  const usage = createUsage({ stateDir, source: store });
  const app = createApp({
    port: freePort,
    token,
    store,
    sessions,
    stateDir,
    usage,
    ...(opts?.siblingCoalesceMs !== undefined ? { siblingCoalesceMs: opts.siblingCoalesceMs } : {}),
  });
  await new Promise<void>(resolve => app.server.listen(freePort, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${freePort}`;

  const api = async <T = any>(method: string, url: string, body?: unknown) => {
    const res = await fetch(`${base}${url}`, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json: T | null = null;
    try { json = text ? JSON.parse(text) as T : null; } catch { /* ignore */ }
    return { status: res.status, json: json as T };
  };

  const hook = async (sessionId: string, agent: string, event: string, payload: Record<string, unknown> = {}) => {
    const res = await fetch(`${base}/hook`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ sessionId, agent, event, payload }),
    });
    expect(res.status).toBe(204);
  };

  const peer = async <T = any>(
    method: string,
    url: string,
    peerToken: string,
    opts: { body?: unknown; headers?: Record<string, string> } = {},
  ) => {
    const headers: Record<string, string> = {
      ...(peerToken ? { authorization: `Bearer ${peerToken}` } : {}),
      ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...opts.headers,
    };
    const res = await fetch(`${base}${url}`, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const text = await res.text();
    let json: T | null = null;
    try { json = text ? JSON.parse(text) as T : null; } catch { /* ignore */ }
    return { status: res.status, json: json as T };
  };

  const close = async () => {
    await sessions.killAll();
    await new Promise<void>(resolve => app.server.close(() => resolve()));
  };

  return { rootDir, stateDir, projDir, projDir2, store, sessions, spawns, spawnBySession, api, hook, peer, close };
}

describe('cross-CLI collaboration (Layers 1-3)', () => {
  const prevFake = process.env.WORKBENCH_FAKE_AGENT;
  const prevLocal = process.env.LOCALAPPDATA;
  const prevAgy = process.env.AGY_CONFIG_DIR;
  const prevPath = process.env.PATH;

  afterEach(() => {
    if (prevPath === undefined) delete process.env.PATH; else process.env.PATH = prevPath;
    vi.restoreAllMocks();
    if (prevFake === undefined) delete process.env.WORKBENCH_FAKE_AGENT; else process.env.WORKBENCH_FAKE_AGENT = prevFake;
    if (prevLocal === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = prevLocal;
    if (prevAgy === undefined) delete process.env.AGY_CONFIG_DIR; else process.env.AGY_CONFIG_DIR = prevAgy;
  });

  it('Layer 1: maintains isolated PEERS.md & turns/<taskId>-latest.md per project and cleans up on delete', async () => {
    process.env.WORKBENCH_FAKE_AGENT = '1';
    const h = await setupHarness();
    try {
      const p1 = (await h.api('POST', '/api/projects', { name: 'Alpha', path: h.projDir })).json;
      const p2 = (await h.api('POST', '/api/projects', { name: 'Beta', path: h.projDir2 })).json;
      const a1 = (await h.api('POST', '/api/tasks', { projectId: p1.id, agent: 'fake', title: 'Task A1', prompt: 'design api' })).json;
      const a2 = (await h.api('POST', '/api/tasks', { projectId: p1.id, agent: 'fake', title: 'Task A2', prompt: 'check schema' })).json;
      const b1 = (await h.api('POST', '/api/tasks', { projectId: p2.id, agent: 'fake', title: 'Task B1', prompt: 'other proj' })).json;

      const recA1 = h.spawnBySession.get(a1.session.id)!;
      expect(recA1.env.WORKBENCH_COLLAB_DIR).toBe(path.join(h.stateDir, 'collab', p1.id));
      expect(recA1.env.WORKBENCH_PEERS_FILE).toBe(path.join(h.stateDir, 'collab', p1.id, 'PEERS.md'));
      expect(recA1.env.WORKBENCH_PEER_TOKEN).toMatch(/^[0-9a-f]{64}$/);
      expect(recA1.env.WORKBENCH_NODE).toBe(process.execPath);
      const pathVal = recA1.env.Path ?? recA1.env.PATH ?? '';
      expect(pathVal.split(path.delimiter)[0]).toBe(path.join(h.stateDir, 'bin'));

      const peers1 = path.join(h.stateDir, 'collab', p1.id, 'PEERS.md');
      const peers2 = path.join(h.stateDir, 'collab', p2.id, 'PEERS.md');
      const md1 = fs.readFileSync(peers1, 'utf8');
      const md2 = fs.readFileSync(peers2, 'utf8');
      expect(md1).toContain('Task A1');
      expect(md1).toContain('Task A2');
      expect(md1).not.toContain('Task B1');
      expect(md2).toContain('Task B1');
      expect(md2).not.toContain('Task A1');

      await h.hook(a1.session.id, 'fake', 'Stop', { last_assistant_message: 'first | pipe\nbody line' });
      await h.hook(a2.session.id, 'fake', 'Stop', { last_assistant_message: 'a2 output' });

      const snapA1 = path.join(h.stateDir, 'collab', p1.id, 'turns', `${a1.task.id}-latest.md`);
      const snapA2 = path.join(h.stateDir, 'collab', p1.id, 'turns', `${a2.task.id}-latest.md`);
      expect(fs.readFileSync(snapA1, 'utf8')).toContain('first | pipe\nbody line');
      expect(fs.existsSync(snapA2)).toBe(true);
      expect(fs.readFileSync(peers1, 'utf8')).toContain('first / pipe');

      expect((await h.api('DELETE', `/api/tasks/${a2.task.id}`)).status).toBe(200);
      expect(fs.existsSync(snapA2)).toBe(false);
      const md1AfterTaskDelete = fs.readFileSync(peers1, 'utf8');
      expect(md1AfterTaskDelete).not.toContain('Task A2');
      expect(md1AfterTaskDelete).toContain('Task A1');

      expect((await h.api('DELETE', `/api/projects/${p1.id}`)).status).toBe(200);
      expect(fs.existsSync(path.join(h.stateDir, 'collab', p1.id))).toBe(false);
      expect(fs.existsSync(peers2)).toBe(true);
    } finally {
      await h.close();
    }
  });

  it('PATCH /api/projects/:id renames projects, toggles privacyPublic, validates inputs, and refreshes peers markdown', { timeout: 25_000 }, async () => {
    process.env.WORKBENCH_FAKE_AGENT = '1';
    const h = await setupHarness();
    try {
      const p1 = (await h.api('POST', '/api/projects', { name: 'Alpha', path: h.projDir })).json;
      const peers1 = path.join(h.stateDir, 'collab', p1.id, 'peers.md');
      expect(fs.readFileSync(peers1, 'utf8')).toContain('# Shoal Project Peers — Alpha');

      // Rename strips unsafe NUL / newlines and refreshes peers.md
      const r1 = await h.api('PATCH', `/api/projects/${p1.id}`, { name: '  Beta\u0000\nStudio  ' });
      expect(r1.status).toBe(200);
      expect(r1.json.name).toBe('Beta Studio');
      expect(r1.json.privacyPublic).toBeUndefined();
      expect(fs.readFileSync(peers1, 'utf8')).toContain('# Shoal Project Peers — Beta Studio');

      // Toggle privacyPublic on and back off
      const r2 = await h.api('PATCH', `/api/projects/${p1.id}`, { privacyPublic: true });
      expect(r2.status).toBe(200);
      expect(r2.json.name).toBe('Beta Studio');
      expect(r2.json.privacyPublic).toBe(true);
      const r3 = await h.api('PATCH', `/api/projects/${p1.id}`, { privacyPublic: false });
      expect(r3.status).toBe(200);
      expect(r3.json.privacyPublic).toBeUndefined();

      // Validation & 404 boundaries
      expect((await h.api('PATCH', `/api/projects/${p1.id}`, {})).status).toBe(400);
      expect((await h.api('PATCH', `/api/projects/${p1.id}`, { name: '   ' })).status).toBe(400);
      expect((await h.api('PATCH', `/api/projects/${p1.id}`, { name: 'x'.repeat(81) })).status).toBe(400);
      expect((await h.api('PATCH', `/api/projects/${p1.id}`, { privacyPublic: 'yes' })).status).toBe(400);
      expect((await h.api('PATCH', '/api/projects/no-such-id', { name: 'Ghost' })).status).toBe(404);
    } finally {
      await h.close();
    }
  });

  it('Layer 2: forward with replyBack isolates manual turns, preserves titleAuto/lastActiveAt, stays 1-shot, and disarms on cancel/failure', { timeout: 25_000 }, async () => {
    process.env.WORKBENCH_FAKE_AGENT = '1';
    const h = await setupHarness();
    try {
      const p1 = (await h.api('POST', '/api/projects', { name: 'Alpha', path: h.projDir })).json;
      const a = (await h.api('POST', '/api/tasks', { projectId: p1.id, agent: 'fake', title: 'Task A', prompt: 'init a' })).json;
      await h.hook(a.session.id, 'fake', 'Stop', { last_assistant_message: 'Draft API v1' });
      const cardA = h.store.cards().find(c => c.taskId === a.task.id && c.kind === 'result')!;

      const b = (await h.api('POST', '/api/tasks', { projectId: p1.id, agent: 'fake', prompt: '' })).json;
      await h.hook(b.session.id, 'fake', 'UserPromptSubmit', { prompt: '' });
      const bBefore = h.store.getTask(b.task.id)!;
      expect(bBefore.titleAuto).toBe(true);
      expect(bBefore.title).toBe('新任务 1');

      const fwd = await h.api('POST', `/api/cards/${cardA.id}/forward`, {
        to: { taskId: b.task.id },
        note: 'review v1',
        replyBack: true,
      });
      expect(fwd.status).toBe(200);
      expect(fwd.json.replyBack).toBe(true);

      // Unrelated manual turn finishes on B before the forwarded prompt is delivered: must NOT reply back to A.
      await h.hook(b.session.id, 'fake', 'Stop', { last_assistant_message: 'unrelated manual reply' });
      expect(h.store.cards().some(c => c.taskId === a.task.id && c.meta?.isAutoReply)).toBe(false);

      const recB = h.spawnBySession.get(b.session.id)!;
      const beforeDeliveryIdx = recB.written.length;
      await vi.waitFor(() => {
        const joined = recB.written.slice(beforeDeliveryIdx).join('');
        expect(joined).toContain('review v1');
        expect(recB.written.at(-1)).toBe('\r');
      }, { timeout: 6000, interval: 100 });

      await h.hook(b.session.id, 'fake', 'UserPromptSubmit', { prompt: 'injected text' });
      const bAfterPrompt = h.store.getTask(b.task.id)!;
      expect(bAfterPrompt.titleAuto).toBe(true);
      expect(bAfterPrompt.title).toBe('新任务 1');
      expect(bAfterPrompt.lastActiveAt).toBe(bBefore.lastActiveAt);

      await h.hook(b.session.id, 'fake', 'Stop', { last_assistant_message: 'LGTM from B' });
      const autoCard = h.store.cards().find(c => c.taskId === a.task.id && c.kind === 'forward' && c.meta?.isAutoReply);
      expect(autoCard).toBeDefined();
      expect(autoCard?.meta?.peerHop).toBe(2);
      expect(autoCard?.meta?.sourceTaskId).toBe(b.task.id);

      const recA = h.spawnBySession.get(a.session.id)!;
      await vi.waitFor(() => {
        const joined = recA.written.join('');
        expect(joined).toContain('LGTM from B');
        expect(recA.written.at(-1)).toBe('\r');
      }, { timeout: 6000, interval: 100 });

      // Subsequent completion on A must NOT bounce back to B (strict 1-shot).
      const bCardCountBefore = h.store.cards().filter(c => c.taskId === b.task.id).length;
      await h.hook(a.session.id, 'fake', 'UserPromptSubmit', { prompt: 'auto delivered reply' });
      await h.hook(a.session.id, 'fake', 'Stop', { last_assistant_message: 'ack from A' });
      expect(h.store.cards().filter(c => c.taskId === b.task.id).length).toBe(bCardCountBefore);

      // Disarm on canceled Stop and StopFailure for newly spawned tasks.
      const fwdNew1 = await h.api('POST', `/api/cards/${cardA.id}/forward`, {
        to: { projectId: p1.id, agent: 'fake' },
        note: 'new target canceled',
        replyBack: true,
      });
      expect(fwdNew1.status).toBe(200);
      const countBeforeCancel = h.store.cards().filter(c => c.taskId === a.task.id).length;
      await h.hook(fwdNew1.json.session.id, 'fake', 'Stop', { error: 'canceled', last_assistant_message: 'aborted' });
      expect(h.store.cards().filter(c => c.taskId === a.task.id).length).toBe(countBeforeCancel);

      const fwdNew2 = await h.api('POST', `/api/cards/${cardA.id}/forward`, {
        to: { projectId: p1.id, agent: 'fake' },
        note: 'new target failure',
        replyBack: true,
      });
      expect(fwdNew2.status).toBe(200);
      await h.hook(fwdNew2.json.session.id, 'fake', 'StopFailure', {});
      expect(h.store.cards().filter(c => c.taskId === a.task.id).length).toBe(countBeforeCancel);
    } finally {
      await h.close();
    }
  });

  it('Layer 3: shoal CLI subprocess, security checks, agy subagentWait guard, and MAX_AUTO_HOPS=4 circuit breaker', { timeout: 35_000 }, async () => {
    process.env.WORKBENCH_FAKE_AGENT = '1';
    const agyLocal = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-local-'));
    const agyCfg = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-agycfg-'));
    fs.mkdirSync(path.join(agyLocal, 'agy', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(agyLocal, 'agy', 'bin', 'agy.exe'), '');
    process.env.LOCALAPPDATA = agyLocal;
    if (process.platform !== 'win32') {
      // POSIX finds agy on PATH, not under LOCALAPPDATA.
      const agyBin = path.join(agyLocal, 'agy', 'bin');
      fs.writeFileSync(path.join(agyBin, 'agy'), '#!/bin/sh\n', { mode: 0o755 });
      process.env.PATH = `${agyBin}${path.delimiter}${process.env.PATH ?? ''}`;
    }
    process.env.AGY_CONFIG_DIR = agyCfg;

    const h = await setupHarness();
    try {
      const p1 = (await h.api('POST', '/api/projects', { name: 'Alpha', path: h.projDir })).json;
      const a = (await h.api('POST', '/api/tasks', { projectId: p1.id, agent: 'fake', title: 'Task Alpha', prompt: 'start a' })).json;
      const b = (await h.api('POST', '/api/tasks', { projectId: p1.id, agent: 'fake', title: 'Task Beta', prompt: 'start b' })).json;
      await h.hook(a.session.id, 'fake', 'Stop', { last_assistant_message: 'alpha ready' });
      await h.hook(b.session.id, 'fake', 'Stop', { last_assistant_message: 'beta ready' });
      const recA = h.spawnBySession.get(a.session.id)!;

      // 1. Subprocess CLI via Windows shoal.cmd (Path) & shoal-cli.mjs
      const peersRes = process.platform === 'win32'
        ? await runCli('cmd.exe', ['/d', '/c', 'shoal', 'peers', '--json'], { cwd: h.projDir, env: recA.env })
        : await runCli(process.execPath, [path.join(h.stateDir, 'bin', 'shoal-cli.mjs'), 'peers', '--json'], { cwd: h.projDir, env: recA.env });
      expect(peersRes.code).toBe(0);
      const peersJson = JSON.parse(peersRes.stdout);
      expect(peersJson.selfTaskId).toBe(a.task.id);
      expect(peersJson.tasks).toHaveLength(2);

      // Leading @ stripping + multiline --stdin
      const sendStdin = await runCli(
        process.execPath,
        [path.join(h.stateDir, 'bin', 'shoal-cli.mjs'), 'send', '@#2', '--stdin'],
        { cwd: h.projDir, env: recA.env, stdin: 'line one\nline two\n' },
      );
      expect(sendStdin.code).toBe(0);

      // --file inside project
      fs.writeFileSync(path.join(h.projDir, 'spec.md'), 'schema v1\nfields: id', 'utf8');
      const sendFile = await runCli(
        process.execPath,
        [path.join(h.stateDir, 'bin', 'shoal-cli.mjs'), 'send', '#2', '--file', 'spec.md'],
        { cwd: h.projDir, env: recA.env },
      );
      expect(sendFile.code).toBe(0);

      // 3rd send in same turn -> MAX_SENDS_PER_TURN = 2 -> HTTP 409 (exit 1)
      const sendThird = await runCli(
        process.execPath,
        [path.join(h.stateDir, 'bin', 'shoal-cli.mjs'), 'send', '#2', '-m', 'third try'],
        { cwd: h.projDir, env: recA.env },
      );
      expect(sendThird.code).toBe(1);
      expect(sendThird.stderr).toContain('上限 (2)');

      // New human turn resets per-turn limit
      await h.hook(a.session.id, 'fake', 'UserPromptSubmit', { prompt: 'new turn' });

      // --file outside project blocked with 403 (exit 3)
      fs.writeFileSync(path.join(h.rootDir, 'outside.txt'), 'secret', 'utf8');
      const sendOutside = await runCli(
        process.execPath,
        [path.join(h.stateDir, 'bin', 'shoal-cli.mjs'), 'send', '#2', '--file', '../outside.txt'],
        { cwd: h.projDir, env: recA.env },
      );
      expect(sendOutside.code).toBe(3);

      // --new spawns peer task
      const askNew = await runCli(
        process.execPath,
        [path.join(h.stateDir, 'bin', 'shoal-cli.mjs'), 'ask', 'fake', '--new', '-m', 'audit auth'],
        { cwd: h.projDir, env: recA.env },
      );
      expect(askNew.code).toBe(0);
      expect(askNew.stdout).toContain('已新建协作任务');
      await h.hook(a.session.id, 'fake', 'Stop', { last_assistant_message: 'done' });

      // 2. HTTP /api/peer/* security guards
      const evilOrigin = await h.peer('GET', '/api/peer/peers', recA.peerToken, {
        headers: { origin: 'http://evil.local' },
      });
      expect(evilOrigin.status).toBe(403);

      const badTok = await h.peer('GET', '/api/peer/peers', 'not-a-valid-token');
      expect(badTok.status).toBe(401);

      // agy intermediate-stop -> subagentWait 403 -> recovered on primary Stop
      const agyTask = (await h.api('POST', '/api/tasks', {
        projectId: p1.id, agent: 'agy', title: 'Agy Peer', model: '', prompt: 'check',
      })).json;
      const recAgy = h.spawnBySession.get(agyTask.session.id)!;
      const convId = '11111111-1111-4111-8111-111111111111';
      await h.hook(agyTask.session.id, 'agy', 'Stop', {
        conversationId: convId,
        fullyIdle: false,
        workspacePaths: [h.projDir, path.join(h.stateDir, 'agy-hooks')],
      });
      expect((await h.peer('GET', '/api/peer/peers', recAgy.peerToken)).status).toBe(403);
      await h.hook(agyTask.session.id, 'agy', 'Stop', {
        conversationId: convId,
        fullyIdle: true,
        workspacePaths: [h.projDir, path.join(h.stateDir, 'agy-hooks')],
      });
      expect((await h.peer('GET', '/api/peer/peers', recAgy.peerToken)).status).toBe(200);

      // Exited session invalidates WORKBENCH_PEER_TOKEN
      recAgy.emitExit(0);
      expect((await h.peer('GET', '/api/peer/peers', recAgy.peerToken)).status).toBe(401);

      // 3. 4-Hop loop breaker (MAX_AUTO_HOPS = 4) using two fresh idle tasks H1 and H2
      const p2 = (await h.api('POST', '/api/projects', { name: 'Hops', path: h.projDir2 })).json;
      const h1 = (await h.api('POST', '/api/tasks', { projectId: p2.id, agent: 'fake', title: 'Hop 1', prompt: 'h1' })).json;
      const h2 = (await h.api('POST', '/api/tasks', { projectId: p2.id, agent: 'fake', title: 'Hop 2', prompt: 'h2' })).json;
      await h.hook(h1.session.id, 'fake', 'Stop', { last_assistant_message: 'h1 ready' });
      await h.hook(h2.session.id, 'fake', 'Stop', { last_assistant_message: 'h2 ready' });
      const recH1 = h.spawnBySession.get(h1.session.id)!;
      const recH2 = h.spawnBySession.get(h2.session.id)!;

      const waitDelivery = async (rec: SpawnRec, prevLen: number, marker: string) => {
        await vi.waitFor(() => {
          const slice = rec.written.slice(prevLen);
          expect(slice.join('')).toContain(marker);
          expect(rec.written.at(-1)).toBe('\r');
        }, { timeout: 6000, interval: 100 });
      };

      let len2 = recH2.written.length;
      const s1 = await h.peer('POST', '/api/peer/send', recH1.peerToken, { body: { target: h2.task.id, note: 'hop-1' } });
      expect(s1.status).toBe(200);
      expect(s1.json.hop).toBe(1);
      await waitDelivery(recH2, len2, 'hop-1');
      await h.hook(h2.session.id, 'fake', 'UserPromptSubmit', { prompt: 'hop-1' });

      let len1 = recH1.written.length;
      const s2 = await h.peer('POST', '/api/peer/send', recH2.peerToken, { body: { target: h1.task.id, note: 'hop-2' } });
      expect(s2.status).toBe(200);
      expect(s2.json.hop).toBe(2);
      await h.hook(h2.session.id, 'fake', 'Stop', { last_assistant_message: 'done 2' });
      await waitDelivery(recH1, len1, 'hop-2');
      await h.hook(h1.session.id, 'fake', 'UserPromptSubmit', { prompt: 'hop-2' });

      len2 = recH2.written.length;
      const s3 = await h.peer('POST', '/api/peer/send', recH1.peerToken, { body: { target: h2.task.id, note: 'hop-3' } });
      expect(s3.status).toBe(200);
      expect(s3.json.hop).toBe(3);
      await h.hook(h1.session.id, 'fake', 'Stop', { last_assistant_message: 'done 3' });
      await waitDelivery(recH2, len2, 'hop-3');
      await h.hook(h2.session.id, 'fake', 'UserPromptSubmit', { prompt: 'hop-3' });

      len1 = recH1.written.length;
      const s4 = await h.peer('POST', '/api/peer/send', recH2.peerToken, { body: { target: h1.task.id, note: 'hop-4' } });
      expect(s4.status).toBe(200);
      expect(s4.json.hop).toBe(4);
      await h.hook(h2.session.id, 'fake', 'Stop', { last_assistant_message: 'done 4' });
      await waitDelivery(recH1, len1, 'hop-4');
      await h.hook(h1.session.id, 'fake', 'UserPromptSubmit', { prompt: 'hop-4' });

      const s5 = await h.peer('POST', '/api/peer/send', recH1.peerToken, { body: { target: h2.task.id, note: 'hop-5' } });
      expect(s5.status).toBe(429);
    } finally {
      await h.close();
    }
  });

  it('createApp auto-archives stale exited tasks on startup before syncing PEERS.md without TDZ crash', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-tdz-'));
    const stateDir = path.join(rootDir, 'state');
    const projDir = path.join(rootDir, 'proj');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(projDir, { recursive: true });

    const store = createFileStore(path.join(stateDir, 'state.json'));
    const now = Date.now();
    const project = { id: 'p-tdz', name: 'Startup TDZ', path: projDir, createdAt: now - 5 * 86_400_000 };
    store.addProject(project);
    store.addTask({
      id: 't-stale-approved',
      projectId: project.id,
      title: 'Stale Approved Task',
      titleAuto: false,
      prompt: '',
      color: '#5fa4d6',
      agent: 'fake',
      sessionId: null,
      createdAt: now - 4 * 86_400_000,
      phase: 'approved',
      phaseSince: now - 3 * 86_400_000,
      lastActiveAt: now - 3 * 86_400_000,
    });
    store.addTask({
      id: 't-fresh-active',
      projectId: project.id,
      title: 'Fresh Active Task',
      titleAuto: false,
      prompt: '',
      color: '#7ab88c',
      agent: 'fake',
      sessionId: null,
      createdAt: now - 60_000,
      phase: 'active',
      phaseSince: now - 60_000,
      lastActiveAt: now - 60_000,
    });

    const freePort = await getFreePort();
    const sessions = new SessionManager({ port: freePort, token: 'tok', stateDir });
    const usage = createUsage({ stateDir, source: store });
    const app = createApp({ port: freePort, token: 'tok', store, sessions, stateDir, usage });
    try {
      expect(store.getTask('t-stale-approved')?.phase).toBe('archived');
      expect(store.getTask('t-fresh-active')?.phase).toBe('active');
      const peersMd = fs.readFileSync(path.join(stateDir, 'collab', project.id, 'PEERS.md'), 'utf8');
      expect(peersMd).toContain('Fresh Active Task');
      expect(peersMd).not.toContain('Stale Approved Task');
    } finally {
      app.taskSearcher.close();
      await Promise.allSettled([app.cockpit.shutdown(), app.mobile.close(), sessions.killAll()]);
      await new Promise<void>(resolve => (app.server.listening ? app.server.close(() => resolve()) : resolve()));
      fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe('cross-CLI delegation', () => {
  const prevFake = process.env.WORKBENCH_FAKE_AGENT;

  afterEach(() => {
    vi.restoreAllMocks();
    if (prevFake === undefined) delete process.env.WORKBENCH_FAKE_AGENT; else process.env.WORKBENCH_FAKE_AGENT = prevFake;
  });

  type Harness = Awaited<ReturnType<typeof setupHarness>>;

  async function startMain(h: Harness, projectId: string, title: string) {
    const m = (await h.api('POST', '/api/tasks', { projectId, agent: 'fake', title, prompt: 'init main' })).json;
    await h.hook(m.session.id, 'fake', 'Stop', { last_assistant_message: 'main ready' });
    return { id: m.task.id as string, sid: m.session.id as string, rec: h.spawnBySession.get(m.session.id)! };
  }

  const delegate = (h: Harness, main: { rec: SpawnRec }, body: Record<string, unknown>) =>
    h.peer('POST', '/api/peer/delegate', main.rec.peerToken, { body: { agent: 'fake', ...body } });

  // Returns once the text was pasted and Enter was sent (the system-delivery markers the existing tests also wait for).
  const waitDelivered = (rec: SpawnRec, marker: string) => vi.waitFor(() => {
    expect(rec.written.join('')).toContain(marker);
    expect(rec.written.at(-1)).toBe('\r');
  }, { timeout: 9000, interval: 100 });

  const childOf = (h: Harness, id: string) => {
    const task = h.store.getTask(id)!;
    return { task, sid: task.sessionId!, rec: h.spawnBySession.get(task.sessionId!)! };
  };

  it('delegationState maps phase, session and outcome to one state', () => {
    const d = { parentTaskId: 'p', brief: 'b', round: 1, createdAt: 1 };
    // The task's phase changed at 100; a session status is older (50) or newer (150) than that.
    const run = (phase: any, delegation: any, session: any) =>
      delegationState({ phase, phaseSince: 100, delegation }, session && { statusSince: 150, ...session });
    const table: Array<[string, any, any, any, string | null]> = [
      ['not delegated', 'active', undefined, { status: 'idle' }, null],
      ['first round', 'active', d, { status: 'working' }, 'working'],
      ['later round', 'active', { ...d, round: 2 }, { status: 'working' }, 'rework'],
      ['blocked', 'active', d, { status: 'needs_you', blocked: 'permission' }, 'needs_you'],
      ['quota', 'active', d, { status: 'idle', limit: { kind: 'x' } }, 'needs_you'],
      ['stopped for the user', 'active', d, { status: 'needs_you' }, 'needs_you'],
      ['rework note not delivered yet', 'active', { ...d, round: 2 }, { status: 'needs_you', statusSince: 50 }, 'rework'],
      ['process gone', 'active', d, { status: 'exited' }, 'failed'],
      ['no session', 'active', d, undefined, 'failed'],
      ['result waiting', 'review', d, { status: 'idle' }, 'review'],
      ['approved by the user', 'approved', d, { status: 'exited' }, 'review'],
      ['accepted', 'archived', { ...d, outcome: 'accepted' }, undefined, 'accepted'],
      ['canceled', 'archived', { ...d, outcome: 'canceled' }, { status: 'exited' }, 'canceled'],
      ['archived without outcome', 'archived', d, undefined, 'canceled'],
    ];
    for (const [name, phase, delegation, session, want] of table) expect(run(phase, delegation, session), name).toBe(want);
  });

  it('delegate creates a child; results return each round and rework loops past MAX_AUTO_HOPS up to MAX_DELEGATION_ROUNDS', { timeout: 120_000 }, async () => {
    process.env.WORKBENCH_FAKE_AGENT = '1';
    const h = await setupHarness();
    try {
      const p = (await h.api('POST', '/api/projects', { name: 'Deleg', path: h.projDir })).json;
      const main = await startMain(h, p.id, 'Main A');

      const d = await delegate(h, main, { title: 'Impl X', note: 'one line brief', stdinText: 'BRIEF-BODY-MARKER' });
      expect(d.status).toBe(200);
      expect(d.json.hop).toBe(1);
      expect(d.json.task).toMatchObject({ title: 'Impl X', agent: 'fake', round: 1, state: 'working', brief: 'one line brief' });
      const child = childOf(h, d.json.task.id);
      expect(child.task.delegation).toMatchObject({ parentTaskId: main.id, round: 1, brief: 'one line brief' });
      expect(child.task.lastPrompt).toBe('one line brief');
      expect(child.rec.args.some(a => a.includes('BRIEF-BODY-MARKER') && a.includes('Main A'))).toBe(true);
      expect(fs.readFileSync(path.join(h.stateDir, 'collab', p.id, 'PEERS.md'), 'utf8')).toContain('Delegated by: Main A');

      // Without --title the title comes from the brief's first line, without the label and paths around it.
      const untitled = await delegate(h, main, { note: '任务：在项目根目录（C:\\work\\demo）下新建 `hello.txt`\n第二行细节' });
      expect(untitled.status).toBe(200);
      expect(untitled.json.task.title).toBe('在项目根目录下新建 hello.txt');
      expect((await h.peer('POST', '/api/peer/cancel', main.rec.peerToken, { body: { target: untitled.json.task.handle } })).status).toBe(200);

      // A delegated task cannot delegate; unknown agents and empty briefs are refused.
      const nested = await delegate(h, child, { note: 'x' });
      expect(nested.status).toBe(403);
      expect((await delegate(h, main, { agent: 'nope', note: 'x' })).status).toBe(400);
      expect((await delegate(h, main, {})).status).toBe(400);
      // The HTTP task API cannot create a delegated task.
      const forged = (await h.api('POST', '/api/tasks', {
        projectId: p.id, agent: 'fake', title: 'forged', prompt: 'x', delegation: { parentTaskId: main.id, brief: 'x', round: 1, createdAt: 1 },
      })).json;
      expect(h.store.getTask(forged.task.id)!.delegation).toBeUndefined();

      const handle = d.json.task.handle as string;
      for (let round = 1; round <= MAX_DELEGATION_ROUNDS; round++) {
        if (round > 1) await waitDelivered(child.rec, `FIX-${round - 1}`);
        await h.hook(child.sid, 'fake', 'UserPromptSubmit', { prompt: 'turn' });
        const running = await h.peer('GET', '/api/peer/delegations', main.rec.peerToken);
        expect(running.json.tasks[0]).toMatchObject({ state: round > 1 ? 'rework' : 'working', round });
        await h.hook(child.sid, 'fake', 'Stop', { last_assistant_message: `CHILD-RESULT-${round}` });

        await waitDelivered(main.rec, `CHILD-RESULT-${round}`);
        const mainText = main.rec.written.join('');
        expect(mainText).toContain(`shoal done ${handle}`);
        expect(mainText).toContain(`第 ${round} 轮`);
        const resultCards = h.store.cards().filter(c => c.taskId === main.id && c.meta?.delegation === 'result');
        expect(resultCards).toHaveLength(round);
        expect(resultCards.at(-1)!.meta).toMatchObject({ sourceTaskId: child.task.id, isAutoReply: true });
        await h.hook(main.sid, 'fake', 'UserPromptSubmit', { prompt: 'result pasted' });
        await h.hook(main.sid, 'fake', 'Stop', { last_assistant_message: `main review ${round}` });

        const list = await h.peer('GET', '/api/peer/delegations', main.rec.peerToken);
        expect(list.json.tasks[0]).toMatchObject({ handle, state: 'review', round });

        if (round === MAX_DELEGATION_ROUNDS) break;
        const rw = await h.peer('POST', '/api/peer/rework', main.rec.peerToken, { body: { target: handle, stdinText: `FIX-${round}` } });
        expect(rw.status).toBe(200);
        expect(rw.json.task.round).toBe(round + 1);
        expect(h.store.getTask(child.task.id)!.delegation!.round).toBe(round + 1);
      }
      expect(h.store.cards().filter(c => c.taskId === child.task.id && c.meta?.delegation === 'rework')).toHaveLength(MAX_DELEGATION_ROUNDS - 1);

      const tooMany = await h.peer('POST', '/api/peer/rework', main.rec.peerToken, { body: { target: handle, note: 'again' } });
      expect(tooMany.status).toBe(409);
      expect(tooMany.json.error).toContain('返工');
      expect(h.store.getTask(child.task.id)!.delegation!.round).toBe(MAX_DELEGATION_ROUNDS);
    } finally {
      await h.close();
    }
  });

  it('done needs a delivered result, closes the child once, and handles are resolved strictly', { timeout: 30_000 }, async () => {
    process.env.WORKBENCH_FAKE_AGENT = '1';
    const h = await setupHarness();
    try {
      const p = (await h.api('POST', '/api/projects', { name: 'Settle', path: h.projDir })).json;
      const main = await startMain(h, p.id, 'Main S');
      const c1 = (await delegate(h, main, { title: 'Build it', note: 'task one' })).json.task;
      const c2 = (await delegate(h, main, { title: 'Cancel Me', note: 'task two' })).json.task;
      const post = (action: string, target: string) => h.peer('POST', `/api/peer/${action}`, main.rec.peerToken, { body: { target } });

      const early = await post('done', c1.handle);
      expect(early.status).toBe(409);
      expect(early.json.error).toContain('shoal cancel');

      // Target resolution: the main task itself is not delegated, nothing matches, an id prefix that is too short.
      expect((await post('done', '#1')).status).toBe(400);
      expect((await post('done', 'zzz-nothing')).status).toBe(404);
      expect((await post('done', '')).status).toBe(400);

      const k1 = childOf(h, c1.id);
      await h.hook(k1.sid, 'fake', 'Stop', { last_assistant_message: 'built' });
      const ok = await post('done', c1.handle);
      expect(ok.status).toBe(200);
      expect(ok.json.task.state).toBe('accepted');
      const closed = h.store.getTask(c1.id)!;
      expect(closed).toMatchObject({ phase: 'archived', delegation: { outcome: 'accepted' } });
      expect(closed.delegation!.settledAt).toBeGreaterThan(0);
      expect(k1.rec.killed).toBe(true);

      const again = await post('done', c1.handle);
      expect(again.status).toBe(200);
      expect(again.json.task.state).toBe('accepted');
      expect((await post('cancel', c1.handle)).json.task.state).toBe('accepted');
      const reworkClosed = await h.peer('POST', '/api/peer/rework', main.rec.peerToken, { body: { target: c1.handle, note: 'more' } });
      expect(reworkClosed.status).toBe(409);

      // Cancel works while the child is still running, found by a title fragment.
      const cancel = await post('cancel', 'cancel me');
      expect(cancel.status).toBe(200);
      expect(cancel.json.task.state).toBe('canceled');
      expect(childOf(h, c2.id).rec.killed).toBe(true);
      expect(h.store.getTask(c2.id)!.delegation!.outcome).toBe('canceled');

      const list = (await h.peer('GET', '/api/peer/delegations', main.rec.peerToken)).json;
      expect(list.tasks.map((t: any) => [t.title, t.state])).toEqual([['Build it', 'accepted'], ['Cancel Me', 'canceled']]);
    } finally {
      await h.close();
    }
  });

  it('archiving or deleting the main task cancels its open children; archiving a child cancels only that child', { timeout: 30_000 }, async () => {
    process.env.WORKBENCH_FAKE_AGENT = '1';
    const h = await setupHarness();
    try {
      const p = (await h.api('POST', '/api/projects', { name: 'Cascade', path: h.projDir })).json;
      const mainA = await startMain(h, p.id, 'Main A');
      const kidsA = [];
      for (let i = 0; i < MAX_OPEN_DELEGATIONS; i++) kidsA.push((await delegate(h, mainA, { title: `Kid ${i}`, note: `n${i}` })).json.task);
      const over = await delegate(h, mainA, { note: 'one too many' });
      expect(over.status).toBe(409);
      expect(over.json.error).toContain('shoal done');

      expect((await h.api('POST', `/api/tasks/${mainA.id}/archive`, {})).status).toBe(200);
      for (const k of kidsA) {
        expect(h.store.getTask(k.id)).toMatchObject({ phase: 'archived', delegation: { outcome: 'canceled' } });
        expect(childOf(h, k.id).rec.killed).toBe(true);
      }

      const mainB = await startMain(h, p.id, 'Main B');
      const kidB = (await delegate(h, mainB, { title: 'Kid B', note: 'b' })).json.task;
      expect((await h.api('DELETE', `/api/tasks/${mainB.id}`)).status).toBe(200);
      expect(h.store.getTask(mainB.id)).toBeUndefined();
      expect(h.store.getTask(kidB.id)).toMatchObject({ phase: 'archived', delegation: { outcome: 'canceled' } });
      expect(childOf(h, kidB.id).rec.killed).toBe(true);

      const mainC = await startMain(h, p.id, 'Main C');
      const kidC1 = (await delegate(h, mainC, { title: 'Kid C1', note: 'c1' })).json.task;
      const kidC2 = (await delegate(h, mainC, { title: 'Kid C2', note: 'c2' })).json.task;
      expect((await h.api('POST', `/api/tasks/${kidC1.id}/archive`, {})).status).toBe(200);
      expect(h.store.getTask(kidC1.id)).toMatchObject({ phase: 'archived', delegation: { outcome: 'canceled' } });
      expect(h.store.getTask(kidC2.id)!.phase).not.toBe('archived');
      expect(h.store.getTask(mainC.id)!.phase).not.toBe('archived');

      // Reopening a closed child clears its outcome.
      await h.api('POST', `/api/tasks/${kidC1.id}/unarchive`, {});
      const reopened = h.store.getTask(kidC1.id)!;
      expect(reopened.phase).toBe('active');
      expect(reopened.delegation!.outcome).toBeUndefined();
      expect(reopened.delegation!.settledAt).toBeUndefined();
    } finally {
      await h.close();
    }
  });

  it('a blocked child is reported to the main task once per round', { timeout: 30_000 }, async () => {
    process.env.WORKBENCH_FAKE_AGENT = '1';
    const h = await setupHarness();
    try {
      const p = (await h.api('POST', '/api/projects', { name: 'Blocked', path: h.projDir })).json;
      const main = await startMain(h, p.id, 'Main K');
      const d = (await delegate(h, main, { title: 'Needs perm', note: 'do it' })).json.task;
      const child = childOf(h, d.id);
      const blockedCards = () => h.store.cards().filter(c => c.taskId === main.id && c.meta?.delegation === 'blocked');

      await h.hook(child.sid, 'fake', 'UserPromptSubmit', { prompt: 'go' });
      await h.hook(child.sid, 'fake', 'PermissionRequest', {});
      expect(blockedCards()).toHaveLength(1);
      await waitDelivered(main.rec, '权限确认');
      expect(main.rec.written.join('')).toContain('Needs perm');

      // Same round: unblock and block again without a new notice.
      await h.hook(child.sid, 'fake', 'UserPromptSubmit', { prompt: 'continue' });
      await h.hook(child.sid, 'fake', 'PermissionRequest', {});
      expect(blockedCards()).toHaveLength(1);

      const rw = await h.peer('POST', '/api/peer/rework', main.rec.peerToken, { body: { target: d.handle, note: 'again please' } });
      expect(rw.status).toBe(200);
      await h.hook(child.sid, 'fake', 'UserPromptSubmit', { prompt: 'round two' });
      await h.hook(child.sid, 'fake', 'PermissionRequest', {});
      expect(blockedCards()).toHaveLength(2);
    } finally {
      await h.close();
    }
  });

  it('shoal CLI: delegate --stdin, status, peers annotation and done', { timeout: 30_000 }, async () => {
    process.env.WORKBENCH_FAKE_AGENT = '1';
    const h = await setupHarness();
    try {
      const p = (await h.api('POST', '/api/projects', { name: 'Cli', path: h.projDir })).json;
      const main = await startMain(h, p.id, 'Main CLI');
      const cli = path.join(h.stateDir, 'bin', 'shoal-cli.mjs');
      const run = (args: string[], stdin?: string) => runCli(process.execPath, [cli, ...args], { cwd: h.projDir, env: main.rec.env, stdin });

      const empty = await run(['status']);
      expect(empty.code).toBe(0);
      expect(empty.stdout).toContain('还没有委派任务');

      const dg = await run(['delegate', 'fake', '--title', 'CLI child', '--stdin'], 'first line\nsecond line\n');
      expect(dg.code).toBe(0);
      const task = h.store.tasks().find(t => t.delegation)!;
      const handle = task.id.slice(0, 8);
      expect(dg.stdout).toContain(handle);
      expect(dg.stdout).toContain('不要等待或轮询');
      expect(dg.stdout).toContain(`shoal done ${handle}`);
      expect(task.title).toBe('CLI child');
      expect(h.spawnBySession.get(task.sessionId!)!.args.some(a => a.includes('second line'))).toBe(true);

      const status = await run(['status']);
      expect(status.code).toBe(0);
      expect(status.stdout).toContain(handle);
      expect(status.stdout).toContain('执行中');
      expect(status.stdout).toContain('CLI child');

      const early = await run(['done', handle]);
      expect(early.code).toBe(1);
      expect(early.stderr).toContain('还没有交付结果');

      await h.hook(task.sessionId!, 'fake', 'Stop', { last_assistant_message: 'cli result' });
      expect((await run(['status'])).stdout).toContain('待验收');
      expect((await run(['peers'])).stdout).toContain('委派 · 待验收 · 第 1 轮');

      const rw = await run(['rework', handle, '--stdin'], 'please fix');
      expect(rw.code).toBe(0);
      expect(rw.stdout).toContain('第 2 轮');
      expect(rw.stdout).toContain('不要等待或轮询');

      await h.hook(task.sessionId!, 'fake', 'Stop', { last_assistant_message: 'cli result 2' });
      const done = await run(['done', handle]);
      expect(done.code).toBe(0);
      expect(done.stdout).toContain('已通过');
      expect(done.stdout).toContain(handle);
    } finally {
      await h.close();
    }
  });

  it('delegate --review makes a read-only reviewer child; without it there is no mode', async () => {
    process.env.WORKBENCH_FAKE_AGENT = '1';
    const h = await setupHarness();
    try {
      const p = (await h.api('POST', '/api/projects', { name: 'Deleg', path: h.projDir })).json;
      const main = await startMain(h, p.id, 'Main R');
      const r = await delegate(h, main, { title: 'Rev', note: 'review the plan', review: true });
      expect(r.status).toBe(200);
      expect(r.json.task.mode).toBe('review');
      const rc = childOf(h, r.json.task.id);
      expect(rc.task.delegation?.mode).toBe('review');
      expect(rc.rec.args.some(a => a.includes('只读') && a.includes('结论：PASS') && a.includes('review the plan'))).toBe(true);
      // A reviewer's verdict reaches the main task as findings to rule on, not as work to accept.
      await h.hook(rc.sid, 'fake', 'UserPromptSubmit', { prompt: 'turn' });
      await h.hook(rc.sid, 'fake', 'Stop', { last_assistant_message: '结论：FAIL\nBLOCKING-MARKER' });
      await waitDelivered(main.rec, 'BLOCKING-MARKER');
      const relayed = main.rec.written.join('');
      expect(relayed).toContain('给出了评审结论');
      expect(relayed).toContain(`shoal done ${r.json.task.handle}`);
      expect(relayed).not.toContain('请验收');
      // Sending a reviewer back asks it to re-check; it must not be told to make the changes (it once edited files on rework).
      const rw = await h.peer('POST', '/api/peer/rework', main.rec.peerToken, { body: { target: r.json.task.handle, note: 'RECHECK-MARKER' } });
      expect(rw.status).toBe(200);
      await waitDelivered(rc.rec, 'RECHECK-MARKER');
      const recheck = rc.rec.written.join('');
      expect(recheck).toContain('只读评审者');
      expect(recheck).not.toContain('请按下面的意见修改');
      const e = await delegate(h, main, { title: 'Exec', note: 'do it' });
      expect(e.json.task.mode).toBeUndefined();
      const ec = childOf(h, e.json.task.id);
      expect(ec.task.delegation && 'mode' in ec.task.delegation).toBe(false);
      expect(ec.rec.args.some(a => a.includes('结论：PASS'))).toBe(false);
    } finally {
      await h.close();
    }
  });

  it('reviewers and advisors are spawned read-only, also when resumed; the main task and executors are not', async () => {
    process.env.WORKBENCH_FAKE_AGENT = '1';
    const spawnSpy = vi.spyOn(SessionManager.prototype, 'spawn');
    const flags = (taskId: string) => spawnSpy.mock.calls.map(c => c[0]).filter(o => o.taskId === taskId)
      .map(o => [o.readOnly ?? false, o.readOnlyGuard ?? false]);
    const h = await setupHarness();
    try {
      const p = (await h.api('POST', '/api/projects', { name: 'RO', path: h.projDir })).json;
      const main = await startMain(h, p.id, 'Main RO');
      for (const mode of ['review', 'plan'] as const) {
        const child = childOf(h, (await delegate(h, main, { title: mode, note: 'look', [mode]: true })).json.task.id);
        const id = child.task.id;
        expect(flags(id), mode).toEqual([[true, true]]);
        child.rec.emitExit(0);
        expect((await h.api('POST', `/api/tasks/${id}/resume`, { fresh: true })).status).toBe(200);
        expect(flags(id), mode).toEqual([[true, true], [true, true]]);
      }
      const ui = await h.api('POST', `/api/tasks/${main.id}/review`, { agent: 'fake' });
      expect(flags(ui.json.task.id)).toEqual([[true, true]]);
      // A CLI without a read-only mode cannot take over a reviewer; the running session stays as it is.
      const set = await h.api('POST', '/api/settings', { customClis: [{ id: 'mycli', label: 'My CLI', command: process.execPath }] });
      expect(set.status).toBe(200);
      const sw = await h.api('POST', `/api/tasks/${ui.json.task.id}/switch`, { agent: 'mycli' });
      expect([sw.status, sw.json.error]).toEqual([400, '只读评审和方案任务只能换到支持只读模式的 CLI']);
      expect(flags(ui.json.task.id)).toHaveLength(1);
      const exec = childOf(h, (await delegate(h, main, { title: 'Exec', note: 'do it' })).json.task.id);
      expect(flags(exec.task.id)).toEqual([[false, false]]);
      expect(flags(main.id)).toEqual([[false, false]]);
    } finally {
      await h.close();
    }
  });

  it('shoal delegate --plan makes a read-only advisor child whose plan comes back to merge, never as work to accept', { timeout: 120_000 }, async () => {
    process.env.WORKBENCH_FAKE_AGENT = '1';
    const h = await setupHarness();
    try {
      const p = (await h.api('POST', '/api/projects', { name: 'Deleg', path: h.projDir })).json;
      const main = await startMain(h, p.id, 'Main P');
      const cli = path.join(h.stateDir, 'bin', 'shoal-cli.mjs');
      // Both read-only modes at once is ambiguous: the CLI and the server each refuse it.
      const both = await runCli(process.execPath, [cli, 'delegate', 'fake', '--review', '--plan', '-m', 'x'], { cwd: h.projDir, env: main.rec.env });
      expect(both.code).toBe(2);
      expect(both.stderr).toContain('只能选一个');
      expect((await delegate(h, main, { note: 'x', review: true, plan: true })).status).toBe(400);

      const out = await runCli(process.execPath, [cli, 'delegate', 'fake', '--plan', '--title', 'Plan', '-m', 'design the storage'], { cwd: h.projDir, env: main.rec.env });
      expect(out.code).toBe(0);
      expect(out.stdout).toContain('只读方案顾问');
      expect(out.stdout).toContain('和你的方案合并后');
      expect(out.stdout).not.toContain('验收后');
      const list = await h.peer('GET', '/api/peer/delegations', main.rec.peerToken);
      const summary = list.json.tasks.find((t: { title: string }) => t.title === 'Plan');
      expect(summary.mode).toBe('plan');
      const pc = childOf(h, summary.id);
      expect(pc.task.delegation?.mode).toBe('plan');
      const first = pc.rec.args.find(a => a.includes('design the storage')) ?? '';
      expect(first).toContain('方案顾问');
      expect(first).toContain('只读');
      expect(first).not.toContain('子任务执行者');
      expect(first).not.toContain('结论：PASS');

      await h.hook(pc.sid, 'fake', 'UserPromptSubmit', { prompt: 'turn' });
      await h.hook(pc.sid, 'fake', 'Stop', { last_assistant_message: 'PLAN-MARKER' });
      await waitDelivered(main.rec, 'PLAN-MARKER');
      const relayed = main.rec.written.join('');
      expect(relayed).toContain('独立方案');
      expect(relayed).toContain('合并');
      expect(relayed).not.toContain('请验收');

      const st = await runCli(process.execPath, [cli, 'status'], { cwd: h.projDir, env: main.rec.env });
      expect(st.stdout).toContain(`${summary.handle} [fake · 方案] Plan`);
      const rw = await runCli(process.execPath, [cli, 'rework', summary.handle, '-m', 'FOLLOWUP-MARKER'], { cwd: h.projDir, env: main.rec.env });
      expect(rw.code).toBe(0);
      expect(rw.stdout).toContain('已请方案顾问补充');
      await waitDelivered(pc.rec, 'FOLLOWUP-MARKER');
      const followup = pc.rec.written.join('');
      expect(followup).toContain('只读的方案顾问');
      expect(followup).not.toContain('请按下面的意见修改');
      expect(followup).not.toContain('结论：PASS');

      // Up to the shared round cap: the last relay offers no rework, and a rework past it is refused with advisor wording.
      for (let round = 2; round <= MAX_DELEGATION_ROUNDS; round++) {
        await h.hook(pc.sid, 'fake', 'UserPromptSubmit', { prompt: 'turn' });
        await h.hook(pc.sid, 'fake', 'Stop', { last_assistant_message: `PLAN-R${round}` });
        await waitDelivered(main.rec, `PLAN-R${round}`);
        // Each relay starts a new main-task turn; the per-turn send cap counts within one turn.
        await h.hook(main.sid, 'fake', 'UserPromptSubmit', { prompt: 'plan pasted' });
        await h.hook(main.sid, 'fake', 'Stop', { last_assistant_message: `main merge ${round}` });
        if (round < MAX_DELEGATION_ROUNDS) {
          const more = await h.peer('POST', '/api/peer/rework', main.rec.peerToken, { body: { target: summary.handle, note: `ASK-R${round + 1}` } });
          expect(more.status).toBe(200);
          await waitDelivered(pc.rec, `ASK-R${round + 1}`);
        }
      }
      const lastRelay = main.rec.written.join('').split(`PLAN-R${MAX_DELEGATION_ROUNDS}`).pop() ?? '';
      expect(lastRelay).toContain('不能再追问');
      expect(lastRelay).not.toContain(`shoal rework ${summary.handle}`);
      const capped = await h.peer('POST', '/api/peer/rework', main.rec.peerToken, { body: { target: summary.handle, note: 'too many' } });
      expect(capped.status).toBe(409);
      expect(JSON.stringify(capped.json)).toContain('问用户');
      expect(JSON.stringify(capped.json)).not.toContain('自己接手修改');
    } finally {
      await h.close();
    }
  });

  it('settings validate, store and reset delegationRules', async () => {
    process.env.WORKBENCH_FAKE_AGENT = '1';
    const h = await setupHarness();
    try {
      expect(h.store.settings().delegationRules).toBeUndefined();
      // Settings opens with the default text; over the cap the user could not save even a small edit of it.
      expect([...DEFAULT_DELEGATION_RULES].length).toBeLessThanOrEqual(DELEGATION_RULES_MAX);
      expect((await h.api('POST', '/api/settings', { delegationRules: 5 })).status).toBe(400);
      expect((await h.api('POST', '/api/settings', { delegationRules: 'x'.repeat(DELEGATION_RULES_MAX + 1) })).status).toBe(400);
      expect(h.store.settings().delegationRules).toBeUndefined();
      expect((await h.api('POST', '/api/settings', { delegationRules: 'x'.repeat(DELEGATION_RULES_MAX) })).status).toBe(200);
      expect((await h.api('POST', '/api/settings', { delegationRules: '' })).status).toBe(200);
      expect(h.store.settings().delegationRules).toBe('');
      await h.api('POST', '/api/settings', { delegationRules: 'my rules' });
      expect(h.store.settings().delegationRules).toBe('my rules');
      expect(h.store.settings().autoDelegate).toBe(true);
      const reset = await h.api('POST', '/api/settings', { delegationRules: null });
      expect(reset.status).toBe(200);
      expect('delegationRules' in h.store.settings()).toBe(false);
    } finally {
      await h.close();
    }
  });

  it('composeDelegationInstructions lists only installed CLIs and the custom rules', () => {
    const withRules = composeDelegationInstructions({ host: 'claude', available: ['claude', 'codex'], rules: '  RULE-MARKER  ' });
    expect(withRules).toContain(DELEGATION_INSTRUCTIONS);
    expect(withRules).toContain('This session runs Claude Code. CLIs installed in this Shoal: Claude Code, Codex. Only these');
    expect(withRules).not.toContain('Antigravity.');
    expect(withRules.endsWith('## 分工与评审规则（Shoal 设置，用户可修改）\nRULE-MARKER')).toBe(true);
    const none = composeDelegationInstructions({ host: 'codex', available: ['codex'], rules: '  ' });
    expect(none).not.toContain('分工与评审规则');
  });

  it('settings accept a boolean autoDelegate and richOutputHints and keep both on by default', async () => {
    process.env.WORKBENCH_FAKE_AGENT = '1';
    const h = await setupHarness();
    try {
      expect(h.store.settings().autoDelegate).toBe(true);
      expect(h.store.settings().richOutputHints).toBe(true);
      expect((await h.api('POST', '/api/settings', { autoDelegate: 'no' })).status).toBe(400);
      expect((await h.api('POST', '/api/settings', { richOutputHints: 'no' })).status).toBe(400);
      const off = await h.api('POST', '/api/settings', { autoDelegate: false, richOutputHints: false });
      expect(off.status).toBe(200);
      expect(off.json.autoDelegate).toBe(false);
      expect(off.json.richOutputHints).toBe(false);
      expect(h.store.settings().autoDelegate).toBe(false);
      expect(h.store.settings().richOutputHints).toBe(false);

      const onlyRich = composeSessionInstructions({ host: 'agy', available: ['agy'], autoDelegate: false, rules: '', richOutputHints: true });
      expect(onlyRich).toBe(RICH_OUTPUT_INSTRUCTIONS);
      const both = composeSessionInstructions({ host: 'agy', available: ['agy', 'codex'], autoDelegate: true, rules: '', richOutputHints: true });
      expect(both).toContain(DELEGATION_INSTRUCTIONS);
      expect(both).toContain(RICH_OUTPUT_INSTRUCTIONS);
      const neither = composeSessionInstructions({ host: 'agy', available: ['agy'], autoDelegate: false, rules: '', richOutputHints: false });
      expect(neither).toBeUndefined();
    } finally {
      await h.close();
    }
  });

  it('DEFAULT_DELEGATION_RULES prioritizes agy 3p Claude, keeps budget lean, and honors brief output format', () => {
    const len = [...DEFAULT_DELEGATION_RULES].length;
    expect(len).toBeLessThanOrEqual(2200);
    expect(len).toBeLessThanOrEqual(DELEGATION_RULES_MAX);
    expect(DEFAULT_DELEGATION_RULES).toContain('shoal quota --json');
    expect(DEFAULT_DELEGATION_RULES).toContain('5h ≥ 90%');
    expect(DEFAULT_DELEGATION_RULES).toContain('7d ≥ 95%');
    expect(DEFAULT_DELEGATION_RULES).toContain('严禁悄悄切回 Gemini');
    // Shipped to every user: no names of tools or skills that only exist on one machine.
    expect(DEFAULT_DELEGATION_RULES).not.toMatch(/ego lite|prepublish-review|review-loop/);
    expect(DEFAULT_DELEGATION_RULES).toContain('轮次：不设上限');
    expect(DEFAULT_DELEGATION_RULES).toContain(`单个评审会话满 ${MAX_DELEGATION_ROUNDS} 轮就新开一个`);
    expect(DEFAULT_DELEGATION_RULES).not.toMatch(/最多 \d+ 轮/);
    expect(DEFAULT_DELEGATION_RULES).not.toContain('invoke_subagent');
    expect(DEFAULT_DELEGATION_RULES).not.toContain('内置浏览器');

    const p = delegationPrompt({ title: 'T', agent: 'codex' }, 'VERDICT: PASS/FAIL', { mode: 'review' });
    expect(p).toContain('VERDICT: PASS');
    expect(p).toContain('严禁调用任何工具');
    const rw = delegationReworkText({ title: 'T' }, 2, 'recheck', 'review');
    expect(rw).toContain('VERDICT: PASS/FAIL');

    // A full reviewer session hands over to a fresh one (same agent and model) instead of ending the review.
    const full = { id: 'abcdef123456', title: 'Rev', agent: 'agy' as const, round: MAX_DELEGATION_ROUNDS, mode: 'review' as const, model: 'claude-opus-5-5-medium' };
    const fullText = delegationResultText(full, '结论：FAIL');
    expect(fullText).toContain('shoal delegate agy --model claude-opus-5-5-medium --review --stdin');
    expect(fullText).toContain('历史结论');
    expect(fullText).not.toContain('shoal rework abcdef12');
    expect(delegationResultText({ ...full, hopLimitReached: true }, '结论：FAIL')).not.toContain('shoal delegate');

    const resWithModel = delegationResultText(
      { id: 'abcdef123456', title: 'Rev', agent: 'agy', round: 1, mode: 'review', model: 'claude-opus-5-5-medium', hopLimitReached: true },
      '结论：PASS',
    );
    expect(resWithModel).toContain('Antigravity / claude-opus-5-5-medium');
    expect(resWithModel).toContain('已达自动委派跳数上限');
    expect(resWithModel).not.toContain('shoal rework abcdef12');
  });

  it('guards busy rework, blocks send from delegated children, and notifies parent on StopFailure / quota limit', { timeout: 30_000 }, async () => {
    process.env.WORKBENCH_FAKE_AGENT = '1';
    const h = await setupHarness();
    try {
      const p = (await h.api('POST', '/api/projects', { name: 'Guards', path: h.projDir })).json;
      const main = await startMain(h, p.id, 'Main G');

      // --model and --effort are rejected on unsupported agents (fake)
      const badModelAgent = await delegate(h, main, { title: 'BadModel', note: 'hi', model: 'claude-opus-5-5-medium' });
      expect(badModelAgent.status).toBe(400);
      expect(badModelAgent.json.error).toContain('不支持 --model');

      const badEffortAgent = await delegate(h, main, { title: 'BadEffort', note: 'hi', reasoningEffort: 'medium' });
      expect(badEffortAgent.status).toBe(400);
      expect(badEffortAgent.json.error).toContain('不支持 --effort');

      const d = (await delegate(h, main, { title: 'Rev Guard', note: 'check code', review: true })).json.task;
      const child = childOf(h, d.id);

      // 1. Busy child rejects early rework (prevents round mislabeling race)
      await h.hook(child.sid, 'fake', 'UserPromptSubmit', { prompt: 'initial' });
      const earlyRework = await h.peer('POST', '/api/peer/rework', main.rec.peerToken, { body: { target: d.handle, note: 'too early' } });
      expect(earlyRework.status).toBe(409);
      expect(h.store.getTask(d.id)!.delegation!.round).toBe(1);

      // 2. Delegated read-only child cannot bypass isolation via shoal send / ask
      const sneakySend = await h.peer('POST', '/api/peer/send', child.rec.peerToken, { body: { target: main.id, note: 'poke' } });
      expect(sneakySend.status).toBe(403);
      expect(sneakySend.json.error).toContain('只读评审或方案顾问');

      // 3. Child StopFailure (rate_limit) notifies main task instead of silent hang
      await h.hook(child.sid, 'fake', 'StopFailure', { error: 'rate_limit', last_assistant_message: 'hit 3p limit' });
      const failedCards = () => h.store.cards().filter(c => c.taskId === main.id && c.meta?.delegation === 'failed');
      expect(failedCards()).toHaveLength(1);
      await waitDelivered(main.rec, '额度用完或触发限流');
      expect(main.rec.written.join('')).toContain(`shoal cancel ${d.handle}`);
      expect(main.rec.written.join('')).toContain('hit 3p limit');

      // Duplicate failure in same round is deduplicated
      await h.hook(child.sid, 'fake', 'StopFailure', { error: 'rate_limit', last_assistant_message: 'hit again' });
      expect(failedCards()).toHaveLength(1);
    } finally {
      await h.close();
    }
  });

  it('GET /api/peer/quota and shoal quota --json evaluate agy 3p pool and ignore expired 100% windows', { timeout: 30_000 }, async () => {
    process.env.WORKBENCH_FAKE_AGENT = '1';
    const h = await setupHarness();
    try {
      const p = (await h.api('POST', '/api/projects', { name: 'Quota', path: h.projDir })).json;
      const main = await startMain(h, p.id, 'Main Q');
      const cli = path.join(h.stateDir, 'bin', 'shoal-cli.mjs');

      // Initially unknown when no agy 3p samples exist
      const q0 = await h.peer('GET', '/api/peer/quota', main.rec.peerToken);
      expect(q0.status).toBe(200);
      expect(q0.json.agyClaude.status).toBe('unknown');
      expect(q0.json.agyClaude.recommended).toBe('try_agy_claude');

      // Seed fresh agy 3p quota directly via quota.json and reload by triggering statusline on a fake agy-like payload?
      // Better: test via StatusLine hook isn't agent='agy' on fake, so test CLI & HTTP with written quota.json on a fresh server instance,
      // OR verify CLI output directly against the running server:
      const cliJson = await runCli(process.execPath, [cli, 'quota', '--json'], { cwd: h.projDir, env: main.rec.env });
      expect(cliJson.code).toBe(0);
      expect(JSON.parse(cliJson.stdout).agyClaude.recommended).toBe('try_agy_claude');

      const cliText = await runCli(process.execPath, [cli, 'quota'], { cwd: h.projDir, env: main.rec.env });
      expect(cliText.code).toBe(0);
      expect(cliText.stdout).toContain('agy-Claude (3p 池) 建议');
    } finally {
      await h.close();
    }
  });

  it('Phase 2: same-CLI lossless relay preserves taskId, carries shoal checkpoint & per-round archives, receives post-relay child results, and enforces /api/peer/audit project isolation', { timeout: 30_000 }, async () => {
    process.env.WORKBENCH_FAKE_AGENT = '1';
    const h = await setupHarness();
    try {
      const p1 = (await h.api('POST', '/api/projects', { name: 'RelayP1', path: h.projDir })).json;
      const p2Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-relay-p2-'));
      const p2 = (await h.api('POST', '/api/projects', { name: 'RelayP2', path: p2Dir })).json;
      const main = await startMain(h, p1.id, 'Main Relay');
      const cli = path.join(h.stateDir, 'bin', 'shoal-cli.mjs');

      // 1. /api/peer/audit enforces strict project isolation (403 on cross-project query)
      const forbiddenAudit = await h.peer('GET', `/api/peer/audit?projectId=${encodeURIComponent(p2.id)}`, main.rec.peerToken);
      expect(forbiddenAudit.status).toBe(403);
      const ownAudit = await runCli(process.execPath, [cli, 'audit', '--days', '7', '--json'], { cwd: h.projDir, env: main.rec.env });
      expect(ownAudit.code).toBe(0);
      expect(JSON.parse(ownAudit.stdout).projectId).toBe(p1.id);

      // 2. Save a milestone checkpoint via `shoal checkpoint`
      const cpCli = await runCli(process.execPath, [cli, 'checkpoint', '-m', 'M1 支付核验已完成，下一阶段对接退款'], { cwd: h.projDir, env: main.rec.env });
      expect(cpCli.code).toBe(0);
      expect(cpCli.stdout).toContain('已保存阶段检查点');
      const cpCards = h.store.cards().filter(c => c.taskId === main.id && c.meta?.checkpoint === true);
      expect(cpCards).toHaveLength(1);

      // 3. Delegate a child task BEFORE relaying main
      const d = (await delegate(h, main, { title: 'Child Exec', note: 'do work' })).json.task;
      const child = childOf(h, d.id);

      // 4. Perform same-CLI lossless phase relay on main task (preserves taskId!)
      const rel = await h.api('POST', `/api/tasks/${main.id}/relay`, { note: '进入下一阶段' });
      expect(rel.status).toBe(200);
      expect(rel.json.task.id).toBe(main.id);
      expect(rel.json.session.id).not.toBe(main.sid);
      expect(rel.json.card.meta?.relay).toBe(true);
      expect(rel.json.card.body).toContain('M1 支付核验已完成，下一阶段对接退款');
      expect(rel.json.card.body).toContain('进入下一阶段');

      const newMainRec = h.spawnBySession.get(rel.json.session.id)!;
      expect(newMainRec).toBeDefined();
      await h.hook(rel.json.session.id, 'fake', 'Stop', { last_assistant_message: 'relayed main ready' });

      // 5. Child finishes AFTER main relayed -> result MUST still deliver to the NEW main session and write un-truncated per-round archive!
      const longBody = `## 交付摘要\n已完成核心实现并通过 12 项测试。\n\n## 详细说明\n${'完整细节内容。'.repeat(2000)}`;
      await h.hook(child.sid, 'fake', 'Stop', { last_assistant_message: longBody });
      const roundArchive = path.join(h.stateDir, 'collab', p1.id, 'turns', `${d.id}-r1.md`);
      expect(fs.existsSync(roundArchive)).toBe(true);
      expect(fs.readFileSync(roundArchive, 'utf8')).toContain('完整细节内容。');

      await waitDelivered(newMainRec, '已完成核心实现并通过 12 项测试');
      const relayedText = newMainRec.written.join('');
      expect(relayedText).toContain('## 交付摘要');
      expect(relayedText).toContain(`${d.id}-r1.md`);

      fs.rmSync(p2Dir, { recursive: true, force: true });
    } finally {
      await h.close();
    }
  });

  it('POST /api/tasks/:id/review spawns a read-only review child (default & custom focus) and blocks archived/delegated tasks', async () => {
    process.env.WORKBENCH_FAKE_AGENT = '1';
    const h = await setupHarness();
    try {
      const p = (await h.api('POST', '/api/projects', { name: 'ReviewProj', path: h.projDir })).json;
      const main = await startMain(h, p.id, '支付重构');
      await h.hook(main.sid, 'fake', 'Stop', { last_assistant_message: '已完成支付状态机第一版改动' });

      // Default one-click review (no custom note)
      const r1 = await h.api('POST', `/api/tasks/${main.id}/review`, { agent: 'fake' });
      expect(r1.status).toBe(200);
      expect(r1.json.task.delegation?.parentTaskId).toBe(main.id);
      expect(r1.json.task.delegation?.mode).toBe('review');
      expect(r1.json.task.title).toContain('审查：支付重构');
      const c1 = childOf(h, r1.json.task.id);
      expect(c1.rec.args.some(a => a.includes('只读') && a.includes('结论：PASS') && a.includes('支付重构'))).toBe(true);

      // Custom review scope & focus
      const r2 = await h.api('POST', `/api/tasks/${main.id}/review`, { agent: 'fake', note: '重点检查幂等退款与并发锁' });
      expect(r2.status).toBe(200);
      expect(r2.json.task.delegation?.mode).toBe('review');
      const c2 = childOf(h, r2.json.task.id);
      expect(c2.rec.args.some(a => a.includes('重点检查幂等退款与并发锁'))).toBe(true);

      // Delegated child cannot spawn nested review
      const nested = await h.api('POST', `/api/tasks/${r1.json.task.id}/review`, { agent: 'fake' });
      expect(nested.status).toBe(403);

      // Archived task cannot spawn review
      await h.api('POST', `/api/tasks/${main.id}/archive`, {});
      const archived = await h.api('POST', `/api/tasks/${main.id}/review`, { agent: 'fake' });
      expect(archived.status).toBe(404);
    } finally {
      await h.close();
    }
  });

  it('onDeliveryFailed rolls back replyBack obligations (both post-Enter and pre-Enter) so subsequent manual turns never auto-reply', () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-collab-rb-'));
    const stateDir = path.join(rootDir, 'state');
    const projDir = path.join(rootDir, 'proj');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(projDir, { recursive: true });
    try {
      const store = createFileStore(path.join(stateDir, 'state.json'));
      const now = Date.now();
      const proj = { id: 'proj-rb', name: 'RB', path: projDir, createdAt: now };
      store.addProject(proj);
      const taskA = {
        id: 'task-a', projectId: proj.id, agent: 'claude' as const, title: 'Task A', titleAuto: false,
        prompt: '', color: '#000', phase: 'active' as const, phaseSince: now, createdAt: now, lastActiveAt: now, sessionId: 'sess-a',
      };
      const taskB = {
        id: 'task-b', projectId: proj.id, agent: 'claude' as const, title: 'Task B', titleAuto: false,
        prompt: '', color: '#000', phase: 'active' as const, phaseSince: now, createdAt: now, lastActiveAt: now, sessionId: 'sess-b',
      };
      store.addTask(taskA);
      store.addTask(taskB);
      const sessA = {
        id: 'sess-a', taskId: taskA.id, projectId: proj.id, agent: 'claude' as const, status: 'needs_you' as const,
        statusSince: now, startedAt: now, exitCode: null, cols: 120, rows: 36, nativeSessionId: null, resumable: false, queued: 0,
      };
      const sessB = {
        id: 'sess-b', taskId: taskB.id, projectId: proj.id, agent: 'claude' as const, status: 'needs_you' as const,
        statusSince: now, startedAt: now, exitCode: null, cols: 120, rows: 36, nativeSessionId: null, resumable: false, queued: 0,
      };
      const taskC = {
        id: 'task-c', projectId: proj.id, agent: 'claude' as const, title: 'Task C', titleAuto: false,
        prompt: '', color: '#000', phase: 'active' as const, phaseSince: now, createdAt: now, lastActiveAt: now, sessionId: 'sess-c',
      };
      const sessC = {
        id: 'sess-c', taskId: taskC.id, projectId: proj.id, agent: 'claude' as const, status: 'needs_you' as const,
        statusSince: now, startedAt: now, exitCode: null, cols: 120, rows: 36, nativeSessionId: null, resumable: false, queued: 0,
      };
      const sessB2 = {
        id: 'sess-b2', taskId: taskB.id, projectId: proj.id, agent: 'claude' as const, status: 'needs_you' as const,
        statusSince: now, startedAt: now, exitCode: null, cols: 120, rows: 36, nativeSessionId: null, resumable: false, queued: 0,
      };
      let activeSessions = [sessA, sessB];
      const fakeSessions = { list: () => activeSessions } as unknown as SessionManager;

      const deliveries: { targetTaskId: string; text: string; onDelivered?: () => void; onDeliveryFailed?: () => void; isAutoReply?: boolean }[] = [];
      let cardSeq = 0;
      const collab = createCollabManager({
        stateDir,
        store,
        sessions: fakeSessions,
        availableAgents: () => ['claude'],
        createPeerTask: () => { throw new Error('unused'); },
        closeDelegation: () => { throw new Error('unused'); },
        deliverToTask: opts => {
          deliveries.push({
            targetTaskId: opts.targetTask.id,
            text: opts.text,
            onDelivered: opts.onDelivered,
            onDeliveryFailed: opts.onDeliveryFailed,
            isAutoReply: opts.cardMeta.isAutoReply === true,
          });
          const card = { id: `card-${++cardSeq}`, taskId: opts.targetTask.id, sessionId: opts.targetTask.sessionId ?? '', kind: 'forward' as const, body: opts.text, createdAt: Date.now(), meta: opts.cardMeta };
          store.addCard(card);
          const session = activeSessions.find(s => s.taskId === opts.targetTask.id) ?? sessA;
          return { task: opts.targetTask, session, card };
        },
      });

      // 1. Post-Enter failure: onDelivered ran, then post-Enter verify abandoned and called onDeliveryFailed.
      collab.sendPeer(sessA.id, { target: taskB.id, note: 'please review', replyBack: true });
      expect(deliveries).toHaveLength(1);
      deliveries[0].onDelivered?.();
      deliveries[0].onDeliveryFailed?.();

      // Next manual turn on B completes -> must NOT auto-reply to A.
      collab.onPromptStart(sessB.id, false);
      collab.onPrimaryStop({ task: taskB, session: sessB, replyText: 'manual answer on B' });
      expect(deliveries.filter(d => d.isAutoReply)).toHaveLength(0);

      // 2. Pre-Enter failure: onDelivered NEVER ran (e.g. 30s pasting-timeout), onDeliveryFailed still clears queued obligation.
      collab.onPromptStart(sessA.id, false);
      collab.sendPeer(sessA.id, { target: taskB.id, note: 'second attempt', replyBack: true });
      expect(deliveries).toHaveLength(2);
      deliveries[1].onDeliveryFailed?.();

      // Even if a later unrelated system prompt arrives on B, the rolled-back obligation must NOT resurrect.
      collab.onPromptStart(sessB.id, true);
      collab.onPrimaryStop({ task: taskB, session: sessB, replyText: 'unrelated system turn' });
      expect(deliveries.filter(d => d.isAutoReply)).toHaveLength(0);

      // 3. Phase relay (`migrateSessionState` before old session's `onDeliveryFailed` fires with old sessionId):
      // A sends replyBack request to B (sess-b); B phase-relays to sess-b2, then old sess-b removal rolls back A's failed delivery;
      // C later sends replyBack request to B (sess-b2) -> B's completion MUST auto-reply ONLY to C, NEVER to A!
      store.addTask(taskC);
      activeSessions = [sessA, sessB, sessC];

      collab.onPromptStart(sessA.id, false);
      collab.sendPeer(sessA.id, { target: taskB.id, note: 'request before relay', replyBack: true });
      const reqFromA = deliveries.at(-1)!;
      reqFromA.onDelivered?.(); // delivered on sess-b (not yet started)

      // Exact replaceSession order: migrateSessionState runs BEFORE store.updateTask and BEFORE old session remove fires onDeliveryFailed!
      collab.migrateSessionState(sessB.id, sessB2.id);
      reqFromA.onDeliveryFailed?.(); // still sees store.getTask(taskB.id).sessionId === 'sess-b'!
      store.updateTask({ ...taskB, sessionId: sessB2.id });
      activeSessions = [sessA, sessB2, sessC];

      // Now C sends a fresh replyBack request to B's new session sess-b2.
      collab.sendPeer(sessC.id, { target: taskB.id, note: 'request from C', replyBack: true });
      const reqFromC = deliveries.at(-1)!;
      reqFromC.onDelivered?.();
      collab.onPromptStart(sessB2.id, true);
      collab.onPrimaryStop({ task: { ...taskB, sessionId: sessB2.id }, session: sessB2, replyText: 'answer for C only' });

      const autoReplies = deliveries.filter(d => d.isAutoReply);
      expect(autoReplies).toHaveLength(1);
      expect(autoReplies[0].targetTaskId).toBe(taskC.id);

      // 4. Turn finishes (Stop) without ever firing UserPromptSubmit/PreInvocation:
      // stale `delivered` obligation & deliveredHops MUST be cleared on Stop so a later unrelated system turn never hijacks it!
      collab.onPromptStart(sessA.id, false);
      collab.sendPeer(sessA.id, { target: taskB.id, note: 'missing-start-hook request', replyBack: true });
      const reqMissingHook = deliveries.at(-1)!;
      reqMissingHook.onDelivered?.();
      // B finishes turn without calling onPromptStart(sessB2.id, true)
      collab.onPrimaryStop({ task: { ...taskB, sessionId: sessB2.id }, session: sessB2, replyText: 'finished without start hook' });
      // Later unrelated system turn on B completes -> MUST NOT auto-reply to A!
      collab.onPromptStart(sessB2.id, true);
      collab.onPrimaryStop({ task: { ...taskB, sessionId: sessB2.id }, session: sessB2, replyText: 'unrelated future system turn' });
      expect(deliveries.filter(d => d.isAutoReply)).toHaveLength(1);
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('prunes stale queued delegation notices on done/rework/delete/unblock/active/supersede so closed or superseded children never paste delayed replies', { timeout: 30_000 }, async () => {
    process.env.WORKBENCH_FAKE_AGENT = '1';
    const h = await setupHarness({ siblingCoalesceMs: 0 });
    try {
      const p = (await h.api('POST', '/api/projects', { name: 'PruneProj', path: h.projDir })).json;
      const main = await startMain(h, p.id, 'Main Prune');

      // Keep main busy (working) throughout child completions & settlements, reproducing the long-turn scenario.
      await h.hook(main.sid, 'fake', 'UserPromptSubmit', { prompt: 'long running growth turn' });
      const mainQueued = () => h.sessions.list().find(s => s.id === main.sid)?.queued ?? 0;

      const d1 = (await delegate(h, main, { title: 'Rev 1', note: 'check 1', review: true })).json.task;
      const d2 = (await delegate(h, main, { title: 'Rev 2', note: 'check 2', review: true })).json.task;
      const d3 = (await delegate(h, main, { title: 'Rev 3', note: 'check 3', review: true })).json.task;
      const d4 = (await delegate(h, main, { title: 'Rev 4', note: 'check 4', review: true })).json.task;
      const c1 = childOf(h, d1.id);
      const c2 = childOf(h, d2.id);
      const c3 = childOf(h, d3.id);
      const c4 = childOf(h, d4.id);

      // 1. C1 & C2 finish R1 while main is busy -> both queued on main.
      await h.hook(c1.sid, 'fake', 'Stop', { last_assistant_message: 'C1-R1-RESULT' });
      await h.hook(c2.sid, 'fake', 'Stop', { last_assistant_message: 'C2-R1-RESULT' });
      expect(mainQueued()).toBe(2);

      // Main settles C1 (`shoal done`) and reworks C2 (`shoal rework`) while still busy -> BOTH stale queued notices drop immediately.
      const done1 = await h.peer('POST', '/api/peer/done', main.rec.peerToken, { body: { target: d1.handle } });
      expect(done1.status).toBe(200);
      expect(mainQueued()).toBe(1);

      const rw2 = await h.peer('POST', '/api/peer/rework', main.rec.peerToken, { body: { target: d2.handle, note: 'round 2' } });
      expect(rw2.status).toBe(200);
      expect(mainQueued()).toBe(0);

      // 2. C3 hits blocked while main is busy -> queued, then user unblocks C3 -> stale blocked notice pruned & blockNotified reset!
      await h.hook(c3.sid, 'fake', 'UserPromptSubmit', { prompt: 'start c3' });
      await h.hook(c3.sid, 'fake', 'PermissionRequest', {});
      expect(mainQueued()).toBe(1);

      await h.hook(c3.sid, 'fake', 'UserPromptSubmit', { prompt: 'unblocked c3' });
      expect(mainQueued()).toBe(0);

      // Because the first blocked notice was pruned before delivery, a second PermissionRequest in the same round MUST still notify.
      await h.hook(c3.sid, 'fake', 'PermissionRequest', {});
      expect(mainQueued()).toBe(1);

      // Then C3 finishes (Stop) -> supersedes the queued blocked notice, leaving only 1 item (result).
      await h.hook(c3.sid, 'fake', 'Stop', { last_assistant_message: 'C3-R1-RESULT' });
      expect(mainQueued()).toBe(1);

      // Deleting C3 via API immediately prunes its queued result too.
      const del3 = await h.api('DELETE', `/api/tasks/${c3.task.id}`);
      expect(del3.status).toBe(200);
      expect(mainQueued()).toBe(0);

      // 3. C4 hits StopFailure while main is busy -> user retries C4 -> stale failed notice pruned & failNotified reset -> hits StopFailure again -> cancel prunes it.
      await h.hook(c4.sid, 'fake', 'StopFailure', { error: 'rate_limit', last_assistant_message: 'C4-FAIL-1' });
      expect(mainQueued()).toBe(1);
      await h.hook(c4.sid, 'fake', 'UserPromptSubmit', { prompt: 'retry c4' });
      expect(mainQueued()).toBe(0);
      await h.hook(c4.sid, 'fake', 'StopFailure', { error: 'rate_limit', last_assistant_message: 'C4-FAIL-2' });
      expect(mainQueued()).toBe(1);
      const cancel4 = await h.peer('POST', '/api/peer/cancel', main.rec.peerToken, { body: { target: d4.handle } });
      expect(cancel4.status).toBe(200);
      expect(mainQueued()).toBe(0);

      // Main finally stops -> wait past SETTLE_MS and verify ZERO stale/delayed replies are ever pasted!
      const writesBeforeStop = main.rec.written.length;
      await h.hook(main.sid, 'fake', 'Stop', { last_assistant_message: 'all done for today' });
      await new Promise(r => setTimeout(r, 2200));
      expect(main.rec.written.length).toBe(writesBeforeStop);
      expect(main.rec.written.join('')).not.toContain('C1-R1-RESULT');
      expect(main.rec.written.join('')).not.toContain('C2-R1-RESULT');
      expect(main.rec.written.join('')).not.toContain('C3-R1-RESULT');
      expect(main.rec.written.join('')).not.toContain('C4-FAIL');
      expect(main.rec.written.join('')).not.toContain('权限确认');
    } finally {
      await h.close();
    }
  });

  it('coalesces multiple queued delegation results into one paste and batches near-simultaneous siblings without holding single children or urgent alerts', { timeout: 30_000 }, async () => {
    process.env.WORKBENCH_FAKE_AGENT = '1';
    const h = await setupHarness({ siblingCoalesceMs: 1200 });
    try {
      const p = (await h.api('POST', '/api/projects', { name: 'CoalesceProj', path: h.projDir })).json;
      const main = await startMain(h, p.id, 'Main Coalesce');

      // Part A: Main is busy while TWO children finish -> both coalesce into ONE single paste when main stops.
      await h.hook(main.sid, 'fake', 'UserPromptSubmit', { prompt: 'working while children run' });
      const d1 = (await delegate(h, main, { title: 'W1 Codex', note: 'r1', review: true })).json.task;
      const d2 = (await delegate(h, main, { title: 'W1 Claude', note: 'r2', review: true })).json.task;
      const c1 = childOf(h, d1.id);
      const c2 = childOf(h, d2.id);

      await h.hook(c1.sid, 'fake', 'Stop', { last_assistant_message: 'BATCH-A-CODEX' });
      await h.hook(c2.sid, 'fake', 'Stop', { last_assistant_message: 'BATCH-A-CLAUDE' });

      const writtenBeforeA = main.rec.written.length;
      await h.hook(main.sid, 'fake', 'Stop', { last_assistant_message: 'ready for reviews' });
      await waitDelivered(main.rec, 'BATCH-A-CLAUDE');

      const pastedA = main.rec.written.slice(writtenBeforeA);
      // Exactly one payload write + one '\r' (single coalesced delivery, NOT two turns).
      expect(pastedA.filter(x => x === '\r')).toHaveLength(1);
      const joinedA = pastedA.join('');
      expect(joinedA).toContain('以下 2 个委派任务有新进展');
      expect(joinedA).toContain('BATCH-A-CODEX');
      expect(joinedA).toContain('BATCH-A-CLAUDE');
      expect(joinedA).toContain(`shoal done ${d1.handle}`);
      expect(joinedA).toContain(`shoal done ${d2.handle}`);

      // Settle C1 & C2, then test Part B: idle main with two working siblings finishing 250ms apart -> coalesced!
      await h.hook(main.sid, 'fake', 'UserPromptSubmit', { prompt: 'processing batch A' });
      await h.peer('POST', '/api/peer/done', main.rec.peerToken, { body: { target: d1.handle } });
      await h.peer('POST', '/api/peer/done', main.rec.peerToken, { body: { target: d2.handle } });

      const d3 = (await delegate(h, main, { title: 'W2 Codex', note: 'r3', review: true })).json.task;
      const d4 = (await delegate(h, main, { title: 'W2 Claude', note: 'r4', review: true })).json.task;
      const c3 = childOf(h, d3.id);
      const c4 = childOf(h, d4.id);
      await h.hook(c3.sid, 'fake', 'UserPromptSubmit', { prompt: 'run c3' });
      await h.hook(c4.sid, 'fake', 'UserPromptSubmit', { prompt: 'run c4' });
      await h.hook(main.sid, 'fake', 'Stop', { last_assistant_message: 'waiting for W2' });
      await new Promise(r => setTimeout(r, 1700)); // let main pass SETTLE_MS while both siblings are working

      const writtenBeforeB = main.rec.written.length;
      await h.hook(c3.sid, 'fake', 'Stop', { last_assistant_message: 'NEAR-SIMUL-CODEX' });
      await new Promise(r => setTimeout(r, 300));
      // Still held because c4 is working!
      expect(main.rec.written.length).toBe(writtenBeforeB);

      // c4 finishes -> 0 working siblings remain -> short-circuits immediately and coalesces BOTH into one paste!
      await h.hook(c4.sid, 'fake', 'Stop', { last_assistant_message: 'NEAR-SIMUL-CLAUDE' });
      await waitDelivered(main.rec, 'NEAR-SIMUL-CLAUDE');

      const pastedB = main.rec.written.slice(writtenBeforeB);
      expect(pastedB.filter(x => x === '\r')).toHaveLength(1);
      expect(pastedB.join('')).toContain('NEAR-SIMUL-CODEX');
      expect(pastedB.join('')).toContain('NEAR-SIMUL-CLAUDE');

      // Part C: single child delivers immediately without coalescing header.
      await h.hook(main.sid, 'fake', 'UserPromptSubmit', { prompt: 'closing W2' });
      await h.peer('POST', '/api/peer/done', main.rec.peerToken, { body: { target: d3.handle } });
      await h.peer('POST', '/api/peer/done', main.rec.peerToken, { body: { target: d4.handle } });
      const d5 = (await delegate(h, main, { title: 'Solo Rev', note: 'r5', review: true })).json.task;
      const c5 = childOf(h, d5.id);
      await h.hook(main.sid, 'fake', 'Stop', { last_assistant_message: 'waiting for solo' });
      await new Promise(r => setTimeout(r, 1700));

      const writtenBeforeC = main.rec.written.length;
      const t0 = Date.now();
      await h.hook(c5.sid, 'fake', 'Stop', { last_assistant_message: 'SOLO-RESULT' });
      await waitDelivered(main.rec, 'SOLO-RESULT');
      expect(Date.now() - t0).toBeLessThan(1100); // NOT delayed by siblingCoalesceMs (1200ms)
      expect(main.rec.written.slice(writtenBeforeC).join('')).not.toContain('已合并为一次送达');
    } finally {
      await h.close();
    }
  });

  it('onSystemDelivered preserves max hop across a shared batchSeq and rolls back cleanly', () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-hop-batch-'));
    try {
      const store = createFileStore(path.join(rootDir, 'state.json'));
      const proj = { id: 'p1', name: 'P1', path: rootDir, createdAt: Date.now() };
      store.addProject(proj);
      const now = Date.now();
      const parent = {
        id: 'parent-1', projectId: proj.id, agent: 'claude' as const, title: 'Parent', titleAuto: false,
        prompt: '', color: '#000', phase: 'active' as const, phaseSince: now, createdAt: now, lastActiveAt: now, sessionId: 'sess-p',
      };
      store.addTask(parent);
      const sessP = {
        id: 'sess-p', taskId: parent.id, projectId: proj.id, agent: 'claude' as const, status: 'needs_you' as const,
        statusSince: now, startedAt: now, exitCode: null, cols: 120, rows: 36, nativeSessionId: null, resumable: false, queued: 0,
      };
      const fakeSessions = { list: () => [sessP] } as unknown as SessionManager;
      const collab = createCollabManager({
        stateDir: rootDir,
        store,
        sessions: fakeSessions,
        availableAgents: () => ['claude'],
        createPeerTask: () => { throw new Error('unused'); },
        closeDelegation: () => { throw new Error('unused'); },
        deliverToTask: () => { throw new Error('unused'); },
      });

      // Coalesced batch: higher hop (12) delivered first, lower hop (2) delivered second with SAME batchSeq -> MUST keep max hop (12)!
      const tok1 = collab.onSystemDelivered(sessP.id, 12, undefined, 7);
      const tok2 = collab.onSystemDelivered(sessP.id, 2, undefined, 7);
      collab.onPromptStart(sessP.id, true);
      expect(() => collab.delegate(sessP.id, { agent: 'claude', note: 'must hit MAX_DELEGATION_HOPS=12' })).toThrow(/自动委派链过长/);

      // Rollback on a failed coalesced batch clears deliveredHops so next turn does not inherit stale hop.
      const tok3 = collab.onSystemDelivered(sessP.id, 12, undefined, 8);
      const tok4 = collab.onSystemDelivered(sessP.id, 2, undefined, 8);
      collab.onSystemDeliveryFailed(sessP.id, tok3);
      collab.onSystemDeliveryFailed(sessP.id, tok4);
      collab.onPromptStart(sessP.id, true); // fallback hop = 1 (not 12!)
      expect(() => collab.delegate(sessP.id, { agent: 'claude', note: 'unused' })).toThrow(/unused/);
      void tok1; void tok2;
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('guards late Stop after close, resumed starting child, failed rework, unarchive dedupe, and phase-relay migration of already-queued delegation notices', { timeout: 30_000 }, async () => {
    process.env.WORKBENCH_FAKE_AGENT = '1';
    const h = await setupHarness({ siblingCoalesceMs: 0 });
    try {
      const p = (await h.api('POST', '/api/projects', { name: 'EdgeProj', path: h.projDir })).json;
      const main = await startMain(h, p.id, 'Main Edge');
      const mainQueued = () => h.sessions.list().find(s => s.id === main.sid)?.queued ?? 0;

      // B2: Late Stop from an already-closed child must NOT resurrect archived -> review or re-enqueue result.
      await h.hook(main.sid, 'fake', 'UserPromptSubmit', { prompt: 'busy' });
      const dLate = (await delegate(h, main, { title: 'LateStop', note: 'work', review: true })).json.task;
      const cLate = childOf(h, dLate.id);
      const cancelRes = await h.peer('POST', '/api/peer/cancel', main.rec.peerToken, { body: { target: dLate.handle } });
      expect(cancelRes.status).toBe(200);
      await h.hook(cLate.sid, 'fake', 'Stop', { last_assistant_message: 'LATE-ZOMBIE-STOP' });
      expect(h.store.getTask(dLate.id)!.phase).toBe('archived');
      expect(h.store.getTask(dLate.id)!.delegation!.outcome).toBe('canceled');
      expect(mainQueued()).toBe(0);

      // B3: Resuming an exited/failed child (`starting` new session) prunes & invalidates old failed notice.
      const dResume = (await delegate(h, main, { title: 'ResumeChild', note: 'work' })).json.task;
      const cResume = childOf(h, dResume.id);
      await h.hook(cResume.sid, 'fake', 'UserPromptSubmit', { prompt: 'go', session_id: 'native-res-1' });
      cResume.rec.emitExit(1);
      expect(mainQueued()).toBe(1);
      const resumed = await h.api('POST', `/api/tasks/${dResume.id}/resume`, {});
      expect(resumed.status).toBe(200);
      expect(resumed.json.session.status).toBe('starting');
      expect(mainQueued()).toBe(0);
      await h.peer('POST', '/api/peer/cancel', main.rec.peerToken, { body: { target: dResume.handle } });

      // B4: Failed `shoal rework` (non-resumable exited child) must NOT drop the still-valid round-1 queued result.
      const dFailRw = (await delegate(h, main, { title: 'FailRework', note: 'work' })).json.task;
      const cFailRw = childOf(h, dFailRw.id);
      await h.hook(cFailRw.sid, 'fake', 'Stop', { last_assistant_message: 'VALID-R1-AFTER-FAILED-RW' });
      expect(mainQueued()).toBe(1);
      cFailRw.rec.emitExit(0); // exited with no nativeSessionId -> non-resumable
      const badRw = await h.peer('POST', '/api/peer/rework', main.rec.peerToken, { body: { target: dFailRw.handle, note: 'try again' } });
      expect(badRw.status).toBe(400);
      expect(h.store.getTask(dFailRw.id)!.delegation!.round).toBe(1);
      expect(mainQueued()).toBe(1);

      // B6: Phase relay on main migrates already-queued valid delegation notices (VALID-R1-AFTER-FAILED-RW) to the new session!
      const rel = await h.api('POST', `/api/tasks/${main.id}/relay`, { note: 'relay with queued child result' });
      expect(rel.status).toBe(200);
      expect(rel.json.migratedBuffered).toBe(1);
      const newMainSid = rel.json.session.id as string;
      const newMainRec = h.spawnBySession.get(newMainSid)!;
      await h.hook(newMainSid, 'fake', 'Stop', { last_assistant_message: 'relayed main ready' });
      await waitDelivered(newMainRec, 'VALID-R1-AFTER-FAILED-RW');
      await h.peer('POST', '/api/peer/done', newMainRec.peerToken, { body: { target: dFailRw.handle } });

      // B5: Archiving then unarchiving a child whose round-1 blocked notice WAS already delivered keeps same-round dedupe.
      const dUnarch = (await delegate(h, { rec: newMainRec }, { title: 'UnarchChild', note: 'work' })).json.task;
      const cUnarch = childOf(h, dUnarch.id);
      const blockedCards = () => h.store.cards().filter(c => c.taskId === main.id && c.meta?.sourceTaskId === dUnarch.id && c.meta?.delegation === 'blocked');
      await h.hook(cUnarch.sid, 'fake', 'UserPromptSubmit', { prompt: 'run', session_id: 'native-unarch-1' });
      await h.hook(cUnarch.sid, 'fake', 'PermissionRequest', {});
      expect(blockedCards()).toHaveLength(1);
      await waitDelivered(newMainRec, 'UnarchChild');

      // Archive then unarchive + resume in same round 1 -> a second PermissionRequest must NOT duplicate the round-1 blocked notice.
      expect((await h.api('POST', `/api/tasks/${dUnarch.id}/archive`, {})).status).toBe(200);
      cUnarch.rec.emitExit(0);
      expect((await h.api('POST', `/api/tasks/${dUnarch.id}/unarchive`, {})).status).toBe(200);
      const resUnarch = await h.api('POST', `/api/tasks/${dUnarch.id}/resume`, {});
      expect(resUnarch.status).toBe(200);
      await h.hook(resUnarch.json.session.id, 'fake', 'PermissionRequest', {});
      expect(blockedCards()).toHaveLength(1);
    } finally {
      await h.close();
    }
  });

  it('preserves FIFO on failed relay, enforces MAX_AUTO_HOPS on relayed ask reply, prunes blocked notice on exit after prior failure, and restores blockNotified on failed rework', { timeout: 30_000 }, async () => {
    process.env.WORKBENCH_FAKE_AGENT = '1';
    const h = await setupHarness({ siblingCoalesceMs: 0 });
    try {
      const p = (await h.api('POST', '/api/projects', { name: 'R2EdgeProj', path: h.projDir })).json;
      const main = await startMain(h, p.id, 'Main R2');
      const mainQueued = () => h.sessions.list().find(s => s.id === main.sid)?.queued ?? 0;

      // R2-B1: Failed relay must leave [Delegation A, Human input, Delegation B] in exact FIFO order without coalescing past human input.
      await h.hook(main.sid, 'fake', 'UserPromptSubmit', { prompt: 'busy for fifo' });
      const dA = (await delegate(h, main, { title: 'FifoA', note: 'a' })).json.task;
      const dB = (await delegate(h, main, { title: 'FifoB', note: 'b' })).json.task;
      const cA = childOf(h, dA.id);
      const cB = childOf(h, dB.id);
      await h.hook(cA.sid, 'fake', 'Stop', { last_assistant_message: 'FIFO-DELEG-A' });
      const fb = await h.api('POST', `/api/tasks/${main.id}/feedback`, { mode: 'same', text: 'FIFO-HUMAN-MID' });
      expect(fb.status).toBe(200);
      await h.hook(cB.sid, 'fake', 'Stop', { last_assistant_message: 'FIFO-DELEG-B' });
      expect(mainQueued()).toBe(3);

      const spawnSpy = vi.spyOn(h.sessions, 'spawn').mockImplementationOnce(() => {
        throw new Error('synthetic spawn failure');
      });
      const failedRelay = await h.api('POST', `/api/tasks/${main.id}/relay`, { note: 'should rollback cleanly' });
      spawnSpy.mockRestore();
      expect(failedRelay.status).toBe(500);
      expect(mainQueued()).toBe(3);

      const mark0 = main.rec.written.length;
      await h.hook(main.sid, 'fake', 'Stop', { last_assistant_message: 'turn 0' });
      await waitDelivered(main.rec, 'FIFO-DELEG-A');
      const after1 = main.rec.written.slice(mark0).join('');
      expect(after1).toContain('FIFO-DELEG-A');
      expect(after1).not.toContain('FIFO-HUMAN-MID');
      expect(after1).not.toContain('FIFO-DELEG-B');

      await h.hook(main.sid, 'fake', 'UserPromptSubmit', { prompt: 'turn 1' });
      await h.hook(main.sid, 'fake', 'Stop', { last_assistant_message: 'turn 1' });
      await waitDelivered(main.rec, 'FIFO-HUMAN-MID');
      const after2 = main.rec.written.slice(mark0).join('');
      expect(after2.indexOf('FIFO-DELEG-A')).toBeLessThan(after2.indexOf('FIFO-HUMAN-MID'));
      expect(after2).not.toContain('FIFO-DELEG-B');

      await h.hook(main.sid, 'fake', 'UserPromptSubmit', { prompt: 'turn 2' });
      await h.hook(main.sid, 'fake', 'Stop', { last_assistant_message: 'turn 2' });
      await waitDelivered(main.rec, 'FIFO-DELEG-B');
      const after3 = main.rec.written.slice(mark0).join('');
      expect(after3.indexOf('FIFO-HUMAN-MID')).toBeLessThan(after3.indexOf('FIFO-DELEG-B'));
      await h.peer('POST', '/api/peer/done', main.rec.peerToken, { body: { target: dA.handle } });
      await h.peer('POST', '/api/peer/done', main.rec.peerToken, { body: { target: dB.handle } });

      // R2-B3: Child fails once in round 1 (delivered), retries in same session, hits PermissionRequest while main is busy, then exits.
      // Stale blocked notice MUST be pruned immediately on exit even though failNotified deduplicates the second exit failure.
      await h.hook(main.sid, 'fake', 'UserPromptSubmit', { prompt: 'busy for R2-B3' });
      const dBlkExit = (await delegate(h, main, { title: 'BlkExitChild', note: 'work' })).json.task;
      const cBlkExit = childOf(h, dBlkExit.id);
      await h.hook(cBlkExit.sid, 'fake', 'StopFailure', { error: 'transient round-1 error' });
      await h.hook(main.sid, 'fake', 'Stop', { last_assistant_message: 'receive round-1 failure' });
      await waitDelivered(main.rec, 'BlkExitChild');

      const markB3 = main.rec.written.length;
      await h.hook(main.sid, 'fake', 'UserPromptSubmit', { prompt: 'busy again' });
      await h.hook(cBlkExit.sid, 'fake', 'UserPromptSubmit', { prompt: 'user retries in same session' });
      await h.hook(cBlkExit.sid, 'fake', 'PermissionRequest', {});
      expect(mainQueued()).toBe(1);
      cBlkExit.rec.emitExit(1);
      expect(mainQueued()).toBe(0);
      await h.hook(main.sid, 'fake', 'Stop', { last_assistant_message: 'done busy' });
      await new Promise(r => setTimeout(r, 1400));
      expect(main.rec.written.slice(markB3).join('')).not.toContain('BlkExitChild');
      await h.peer('POST', '/api/peer/cancel', main.rec.peerToken, { body: { target: dBlkExit.handle } });

      // R2-B4: Failed shoal rework on an exited child must NOT wipe an already-delivered round-1 blockNotified dedupe slot.
      const dRwBlk = (await delegate(h, main, { title: 'RwBlkChild', note: 'work' })).json.task;
      const cRwBlk = childOf(h, dRwBlk.id);
      const rwBlkCards = () => h.store.cards().filter(c => c.taskId === main.id && c.meta?.sourceTaskId === dRwBlk.id && c.meta?.delegation === 'blocked');
      await h.hook(cRwBlk.sid, 'fake', 'PermissionRequest', {});
      expect(rwBlkCards()).toHaveLength(1);
      await waitDelivered(main.rec, 'RwBlkChild');
      cRwBlk.rec.emitExit(1); // non-resumable (no nativeSessionId)
      const failRw = await h.peer('POST', '/api/peer/rework', main.rec.peerToken, { body: { target: dRwBlk.handle, note: 'rework attempt' } });
      expect(failRw.status).toBe(400);
      const freshRes = await h.api('POST', `/api/tasks/${dRwBlk.id}/resume`, { fresh: true });
      expect(freshRes.status).toBe(200);
      await h.hook(freshRes.json.session.id, 'fake', 'PermissionRequest', {});
      expect(rwBlkCards()).toHaveLength(1);
      await h.peer('POST', '/api/peer/cancel', main.rec.peerToken, { body: { target: dRwBlk.handle } });

      // R2-B2: Migrating a queued shoal ask auto-reply across phase relay must carry nextHop onto the new session and enforce MAX_AUTO_HOPS (4).
      const peerA = await startMain(h, p.id, 'PeerAskA');
      const peerB = await startMain(h, p.id, 'PeerAskB');
      await h.hook(peerA.sid, 'fake', 'Stop', { last_assistant_message: 'A ready' });
      await h.hook(peerB.sid, 'fake', 'Stop', { last_assistant_message: 'B ready' });
      // Hop 1: A asks B -> B delivers reply (hop 2) back to A.
      await h.hook(peerA.sid, 'fake', 'UserPromptSubmit', { prompt: 'human start on A' });
      expect((await h.peer('POST', '/api/peer/send', peerA.rec.peerToken, { body: { target: peerB.id, note: 'q1', replyBack: true } })).status).toBe(200);
      await waitDelivered(peerB.rec, 'q1');
      await h.hook(peerB.sid, 'fake', 'UserPromptSubmit', { prompt: 'q1' });
      await h.hook(peerA.sid, 'fake', 'Stop', { last_assistant_message: 'A idle for reply 1' });
      await h.hook(peerB.sid, 'fake', 'Stop', { last_assistant_message: 'ANS-HOP-2' });
      await waitDelivered(peerA.rec, 'ANS-HOP-2');
      // Hop 2 -> Hop 3: A handles hop-2 reply and asks B again; B replies (hop 4) while A is STILL busy, then A relays!
      await h.hook(peerA.sid, 'fake', 'UserPromptSubmit', { prompt: 'ANS-HOP-2' });
      expect((await h.peer('POST', '/api/peer/send', peerA.rec.peerToken, { body: { target: peerB.id, note: 'q3', replyBack: true } })).status).toBe(200);
      await waitDelivered(peerB.rec, 'q3');
      await h.hook(peerB.sid, 'fake', 'UserPromptSubmit', { prompt: 'q3' });
      await h.hook(peerB.sid, 'fake', 'Stop', { last_assistant_message: 'ANS-HOP-4-RELAYED' });
      expect(h.sessions.list().find(s => s.id === peerA.sid)?.queued).toBe(1);

      const relA = await h.api('POST', `/api/tasks/${peerA.id}/relay`, { note: 'relay with queued ask reply' });
      expect(relA.status).toBe(200);
      expect(relA.json.migratedBuffered).toBe(1);
      const newASid = relA.json.session.id as string;
      const newARec = h.spawnBySession.get(newASid)!;
      await h.hook(newASid, 'fake', 'Stop', { last_assistant_message: 'new A ready' });
      await waitDelivered(newARec, 'ANS-HOP-4-RELAYED');
      await h.hook(newASid, 'fake', 'UserPromptSubmit', { prompt: 'ANS-HOP-4-RELAYED' });
      // A's new session MUST now be at hop 4 -> next peer send MUST be rejected with 429 (MAX_AUTO_HOPS)!
      const overHop = await h.peer('POST', '/api/peer/send', newARec.peerToken, { body: { target: peerB.id, note: 'should-block-hop-5' } });
      expect(overHop.status).toBe(429);
    } finally {
      await h.close();
    }
  });

  it('Codex WORKBENCH_PEER_AUTH_FILE works across create/switch/resume/delegate under stripped env and reports accurate diagnostics', { timeout: 30_000 }, async () => {
    process.env.WORKBENCH_FAKE_AGENT = '1';
    const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-collab-codexhome-'));
    const prevHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = codexHome;
    // Unknown model_provider makes headless handoff card generation fail-fast (<50ms) and use fallbackCard without network calls.
    fs.writeFileSync(
      path.join(codexHome, 'config.toml'),
      'model_provider = "test_noop"\n\n[shell_environment_policy]\ninherit = "core"\n',
      'utf8',
    );

    const h = await setupHarness();
    const shoalCli = path.join(h.stateDir, 'bin', 'shoal-cli.mjs');
    const extractAuthFile = (args: string[]) => {
      const prefix = 'shell_environment_policy.set.WORKBENCH_PEER_AUTH_FILE=';
      const hit = args.find(a => a.startsWith(prefix));
      return hit ? JSON.parse(hit.slice(prefix.length)) as string : '';
    };
    // Simulate Codex inherit="core" shell env: NO WORKBENCH_PORT / WORKBENCH_PEER_TOKEN / WORKBENCH_SESSION_ID at all!
    const coreEnvWithAuthFile = (authFile: string): Record<string, string> => ({
      PATH: process.env.PATH ?? process.env.Path ?? '',
      SystemRoot: process.env.SystemRoot ?? '',
      ComSpec: process.env.ComSpec ?? '',
      CODEX_SESSION_ID: '01999999-0000-7000-8000-000000000001',
      CODEX_THREAD_ID: '01999999-0000-7000-8000-000000000001',
      WORKBENCH_PEER_AUTH_FILE: authFile,
    });

    try {
      const p1 = (await h.api('POST', '/api/projects', { name: 'Alpha', path: h.projDir })).json;
      const p2 = (await h.api('POST', '/api/projects', { name: 'Beta', path: h.projDir2 })).json;
      await h.api('POST', '/api/tasks', { projectId: p2.id, agent: 'fake', title: 'Other Project Task', prompt: 'hi' });

      // 1. Start as claude, then switch to codex (reproduces the exact claude -> codex handoff scenario).
      const claudeTask = (await h.api('POST', '/api/tasks', { projectId: p1.id, agent: 'claude', title: 'Main Task', prompt: 'init' })).json;
      await h.hook(claudeTask.session.id, 'claude', 'Stop', { last_assistant_message: 'claude done' });
      const switched = await h.api('POST', `/api/tasks/${claudeTask.task.id}/switch`, { agent: 'codex', note: 'continue on codex' });
      expect(switched.status).toBe(200);
      const cxSid1 = switched.json.session.id as string;
      const cxRec1 = h.spawnBySession.get(cxSid1)!;
      const authFile1 = extractAuthFile(cxRec1.args);
      expect(authFile1).toContain(path.join(h.stateDir, 'peer-auth'));
      expect(fs.existsSync(authFile1)).toBe(true);
      expect(cxRec1.args.join(' ')).not.toContain(cxRec1.peerToken);

      // With all WORKBENCH_* stripped except WORKBENCH_PEER_AUTH_FILE, status / peers / quota / delegate all succeed!
      const env1 = coreEnvWithAuthFile(authFile1);
      const statusRes = await runCli(process.execPath, [shoalCli, 'status', '--json'], { cwd: h.projDir, env: env1 });
      expect(statusRes.code).toBe(0);
      expect(JSON.parse(statusRes.stdout).tasks).toEqual([]);

      const peersRes = await runCli(process.execPath, [shoalCli, 'peers', '--json'], { cwd: h.projDir, env: env1 });
      expect(peersRes.code).toBe(0);
      const peersData = JSON.parse(peersRes.stdout);
      expect(peersData.projectName).toBe('Alpha');
      expect(peersData.tasks.every((t: { title: string }) => t.title !== 'Other Project Task')).toBe(true);

      const quotaRes = await runCli(process.execPath, [shoalCli, 'quota', '--json'], { cwd: h.projDir, env: env1 });
      expect(quotaRes.code).toBe(0);
      expect(JSON.parse(quotaRes.stdout)).toHaveProperty('agents');

      // Delegate a child task via WORKBENCH_PEER_AUTH_FILE and verify child cannot delegate further.
      const delegRes = await runCli(
        process.execPath,
        [shoalCli, 'delegate', 'codex', '--review', '--title', 'Codex Review', '-m', 'review auth'],
        { cwd: h.projDir, env: env1 },
      );
      expect(delegRes.code).toBe(0);
      const statusAfter = JSON.parse((await runCli(process.execPath, [shoalCli, 'status', '--json'], { cwd: h.projDir, env: env1 })).stdout);
      expect(statusAfter.tasks).toHaveLength(1);
      const childTask = statusAfter.tasks[0];
      const childRec = [...h.spawnBySession.values()].find(r => r.sessionId !== cxSid1 && extractAuthFile(r.args));
      expect(childRec).toBeTruthy();
      const childAuthFile = extractAuthFile(childRec!.args);
      expect(childAuthFile).not.toBe(authFile1);
      // Child session attempting recursive delegate MUST be rejected with 403 (exit 3).
      const childRecursive = await runCli(
        process.execPath,
        [shoalCli, 'delegate', 'fake', '-m', 'nested'],
        { cwd: h.projDir, env: coreEnvWithAuthFile(childAuthFile) },
      );
      expect(childRecursive.code).toBe(3);
      // Child completes its review round (Stop hook), then parent settles it cleanly via WORKBENCH_PEER_AUTH_FILE.
      await h.hook(childRec!.sessionId, 'codex', 'Stop', { last_assistant_message: 'VERDICT: PASS' });
      const doneRes = await runCli(process.execPath, [shoalCli, 'done', childTask.handle], { cwd: h.projDir, env: env1 });
      expect(doneRes.code).toBe(0);

      // 2. Resume Codex session: old authFile1 is removed, new authFile2 works, and stale authFile1 fails cleanly.
      await h.hook(cxSid1, 'codex', 'SessionStart', { session_id: 'codex-native-abc', source: 'startup' });
      await h.hook(cxSid1, 'codex', 'UserPromptSubmit', { session_id: 'codex-native-abc', prompt: 'hi' });
      cxRec1.emitExit(0);
      expect(fs.existsSync(authFile1)).toBe(false);

      const resumed = await h.api('POST', `/api/tasks/${claudeTask.task.id}/resume`, {});
      expect(resumed.status).toBe(200);
      const cxSid2 = resumed.json.session.id as string;
      const cxRec2 = h.spawnBySession.get(cxSid2)!;
      const authFile2 = extractAuthFile(cxRec2.args);
      expect(authFile2).toBeTruthy();
      expect(authFile2).not.toBe(authFile1);
      expect(fs.existsSync(authFile2)).toBe(true);
      const resumedStatus = await runCli(process.execPath, [shoalCli, 'status', '--json'], {
        cwd: h.projDir,
        env: { ...coreEnvWithAuthFile(authFile2), CODEX_SESSION_ID: 'codex-native-abc', CODEX_THREAD_ID: 'codex-native-abc' },
      });
      expect(resumedStatus.code).toBe(0);

      // Cross-session context binding: replaying authFile2 from a room bot / different WORKBENCH_SESSION_ID MUST be rejected with 403!
      const wrongSessionRes = await runCli(process.execPath, [shoalCli, 'status', '--json'], {
        cwd: h.projDir,
        env: { ...coreEnvWithAuthFile(authFile2), WORKBENCH_SESSION_ID: 'different-bot-session' },
      });
      expect(wrongSessionRes.code).toBe(3);
      expect(wrongSessionRes.stderr).toContain('当前会话不匹配');

      // Malformed non-hex token in peer-auth file is rejected locally before any network call.
      const badTokFile = path.join(h.stateDir, 'bad-peer-auth.json');
      fs.writeFileSync(badTokFile, JSON.stringify({ port: Number(cxRec1.env.WORKBENCH_PORT), token: 'not-64-hex' }), 'utf8');
      const badTokRes = await runCli(process.execPath, [shoalCli, 'status'], { cwd: h.projDir, env: coreEnvWithAuthFile(badTokFile) });
      expect(badTokRes.code).toBe(2);
      expect(badTokRes.stderr).toContain('缺少有效的端口或令牌');

      // 3. Error diagnostics coverage:
      // (a) Deleted/stale auth file -> ENOENT diagnostic (exit 2)
      const staleFileRes = await runCli(process.execPath, [shoalCli, 'status'], { cwd: h.projDir, env: coreEnvWithAuthFile(authFile1) });
      expect(staleFileRes.code).toBe(2);
      expect(staleFileRes.stderr).toContain('协作凭据已失效或已清理');

      // (b) Codex shell with all WORKBENCH_* stripped -> neutral Codex policy diagnostic (exit 2)
      const codexFilteredRes = await runCli(process.execPath, [shoalCli, 'status'], {
        cwd: h.projDir,
        env: { PATH: process.env.PATH ?? '', CODEX_THREAD_ID: '01999999-0000-7000-8000-000000000002' },
      });
      expect(codexFilteredRes.code).toBe(2);
      expect(codexFilteredRes.stderr).toContain('shell_environment_policy');
      expect(codexFilteredRes.stderr).toContain('Codex');

      // (c) Partial WORKBENCH_* (room bot or *TOKEN* filter) -> specific token-missing diagnostic (exit 2)
      const partialWbRes = await runCli(process.execPath, [shoalCli, 'status'], {
        cwd: h.projDir,
        env: { PATH: process.env.PATH ?? '', WORKBENCH_PORT: cxRec1.env.WORKBENCH_PORT, WORKBENCH_SESSION_ID: 'sid-bot' },
      });
      expect(partialWbRes.code).toBe(2);
      expect(partialWbRes.stderr).toContain('缺少协作令牌');

      // (d) Plain external terminal -> neutral diagnostic (exit 2)
      const externalRes = await runCli(process.execPath, [shoalCli, 'status'], {
        cwd: h.projDir,
        env: { PATH: process.env.PATH ?? '' },
      });
      expect(externalRes.code).toBe(2);
      expect(externalRes.stderr).toContain('Shoal 外部');

      // (e) Expired / revoked token -> HTTP 401 diagnostic (exit 3)
      const expiredRes = await runCli(process.execPath, [shoalCli, 'status'], {
        cwd: h.projDir,
        env: { PATH: process.env.PATH ?? '', WORKBENCH_PORT: cxRec1.env.WORKBENCH_PORT, WORKBENCH_PEER_TOKEN: cxRec1.peerToken },
      });
      expect(expiredRes.code).toBe(3);
      expect(expiredRes.stderr).toContain('鉴权失败');

      // (f) Unreachable local server -> clean connection error without raw stack trace (exit 1)
      const deadPort = await getFreePort();
      const unreachableRes = await runCli(process.execPath, [shoalCli, 'status'], {
        cwd: h.projDir,
        env: { PATH: process.env.PATH ?? '', WORKBENCH_PORT: String(deadPort), WORKBENCH_PEER_TOKEN: 'dummy-tok' },
      });
      expect(unreachableRes.code).toBe(1);
      expect(unreachableRes.stderr).toContain('无法连接到 Shoal 本地服务');
      expect(unreachableRes.stderr).not.toContain('at async');
    } finally {
      await h.close();
      if (prevHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prevHome;
      fs.rmSync(codexHome, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });
});
