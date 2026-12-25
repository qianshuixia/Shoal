import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MobileAdminStatus, MobilePairClaimResult, ServerMsg, Snapshot, TaskConversationResponse } from '../shared/protocol.ts';
import { createApp, pruneAttachments } from './http.ts';
import { sanitizeActivityForMobile, sanitizeSessionForMobile, sanitizeTaskForMobile, scrubErrorForMobile, scrubStatePaths } from './mobile.ts';
import { projectTodoForMobile } from './cockpit.ts';
import * as handoff from './handoff.ts';
import { SessionManager } from './sessions.ts';
import { createFileStore } from './store.ts';
import { createUsage } from './usage.ts';

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as AddressInfo).port;
      s.close(() => resolve(p));
    });
    s.on('error', reject);
  });
}

async function rawHttp(port: number, method: string, reqPath: string, headers: Record<string, string> = {}, body?: string) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path: reqPath, headers },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

describe('mobile gateway & security integration', () => {
  const cleanups: (() => Promise<void>)[] = [];
  const prevFake = process.env.WORKBENCH_FAKE_AGENT;

  afterEach(async () => {
    process.env.WORKBENCH_FAKE_AGENT = prevFake;
    vi.restoreAllMocks();
    while (cleanups.length) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  async function bootApp() {
    process.env.WORKBENCH_FAKE_AGENT = '1';
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-mob-'));
    const repo = path.join(tmp, 'proj');
    fs.mkdirSync(repo, { recursive: true });
    const mainPort = await getFreePort();
    const sessions = new SessionManager({ port: mainPort, token: 'hook-tok', stateDir: tmp });
    const store = createFileStore(path.join(tmp, 'state.json'));
    const usage = createUsage({
      stateDir: tmp,
      source: { sessions: () => sessions.list(), tasks: () => store.tasks(), projects: () => store.projects() },
    });
    const app = createApp({
      port: mainPort,
      mobilePort: 0,
      token: 'hook-tok',
      store,
      sessions,
      stateDir: tmp,
      usage,
    });
    await new Promise<void>(resolve => app.server.listen(mainPort, '127.0.0.1', resolve));
    await app.mobile.ready();

    cleanups.push(async () => {
      await app.mobile.close();
      await sessions.killAll();
      await new Promise<void>(resolve => app.server.close(() => resolve()));
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
    });

    return { tmp, repo, mainPort, sessions, store, app };
  }

  it('sets production static security headers and returns 400 for malformed path parameters', async () => {
    const { mainPort } = await bootApp();
    const page = await rawHttp(mainPort, 'HEAD', '/');
    expect(page.headers['content-security-policy']).toContain("script-src 'self';");
    expect(page.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(page.headers['x-content-type-options']).toBe('nosniff');
    expect(page.headers['x-frame-options']).toBe('DENY');
    expect(page.headers['referrer-policy']).toBe('no-referrer');
    for (const [method, pathname] of [
      ['GET', '/bad%ZZ'], ['GET', '/api/projects/%ZZ/changes'], ['POST', '/api/projects/%ZZ/archive-stopped'],
      ['DELETE', '/api/mobile/admin/devices/%ZZ'], ['POST', '/api/tasks/%ZZ/feedback'],
    ]) {
      const headers = method === 'POST' ? { 'content-type': 'application/json' } : {} as Record<string, string>;
      expect((await rawHttp(mainPort, method, pathname, headers, method === 'POST' ? '{}' : undefined)).status, pathname).toBe(400);
    }
  });

  it('streams desktop attachments, rejects invalid headers and cleans up oversized chunked uploads', async () => {
    const { tmp, mainPort } = await bootApp();
    const origin = `http://127.0.0.1:${mainPort}`;
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR42mMAAQAABQABoIJXOQAAAABJRU5ErkJggg==', 'base64');
    const image = await fetch(`${origin}/api/attachments/image`, { method: 'POST', headers: { 'content-type': 'image/png' }, body: png });
    expect(image.status).toBe(200);
    const saved = await image.json() as { path: string; name: string };
    expect(fs.readFileSync(saved.path)).toEqual(png);
    const invalid = await fetch(`${origin}/api/attachments`, { method: 'POST', headers: { 'content-type': 'image/png' }, body: 'not an image' });
    expect(invalid.status).toBe(415);
    const file = await fetch(`${origin}/api/attachments/file`, {
      method: 'POST', headers: { 'x-file-name': encodeURIComponent('测试 附件.txt') }, body: '附件正文',
    });
    expect(file.status).toBe(200);
    const attachment = await file.json() as { path: string; name: string; originalName: string; size: number };
    expect(attachment).toMatchObject({ originalName: '测试 附件.txt', size: Buffer.byteLength('附件正文') });
    expect(fs.readFileSync(attachment.path, 'utf8')).toBe('附件正文');
    const over = await rawHttp(mainPort, 'POST', '/api/attachments/file', {
      'x-file-name': 'large.txt', 'content-length': String(101 * 1024 * 1024), connection: 'close',
    });
    expect(over.status).toBe(413);
    expect(over.body).toContain('100 MB');

    const response = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(`${origin}/api/attachments/image`, { method: 'POST', headers: { 'content-type': 'image/png' } }, res => {
        let body = '';
        res.setEncoding('utf8').on('data', chunk => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode!, body }));
      });
      req.on('error', reject);
      req.setTimeout(3_000, () => req.destroy(new Error('chunked upload timed out')));
      const chunk = Buffer.alloc(1024 * 1024);
      let count = 0;
      const pump = () => {
        while (count++ < 21) if (!req.write(chunk)) { req.once('drain', pump); return; }
        req.end();
      };
      pump();
    });
    expect(response.status).toBe(413);
    expect(response.body).toContain('20 MB');
    expect(fs.readdirSync(path.join(tmp, 'attachments')).sort()).toEqual([saved.name, attachment.name].sort());
  });

  it('prunes stale managed attachments while preserving current task references and unrelated files', async () => {
    const { tmp } = await bootApp();
    const directory = path.join(tmp, 'attachments');
    fs.mkdirSync(directory);
    const expired = Date.now() / 1000 - 8 * 24 * 60 * 60;
    const active = '1-12345678-诊断.txt';
    for (const name of [active, '2-12345678.png', '3-12345678.pdf.tmp', 'unmanaged.txt']) {
      const file = path.join(directory, name);
      fs.writeFileSync(file, name);
      fs.utimesSync(file, expired, expired);
    }
    fs.writeFileSync(path.join(directory, '4-12345678.png'), 'just uploaded');
    await pruneAttachments(tmp, () => new Set([active]));
    expect(fs.readdirSync(directory).sort()).toEqual([active, '4-12345678.png', 'unmanaged.txt']);
  });

  it('scrubs Unicode attachment names and activity fields and hides draft versions', () => {
    const state = path.join(os.tmpdir(), 'state has spaces');
    const project = path.join(os.tmpdir(), 'project has spaces');
    const image = path.join(state, 'attachments', '1-12345678-截图.png');
    const file = path.join(state, 'attachments', '2-12345678-日志.txt');
    const privatePath = path.join(project, 'src', 'index.ts');
    const activity = sanitizeActivityForMobile({
      sessionId: 's', turnStartedAt: 1, lastProgressAt: 1, phase: 'tool', summary: `读取 ${privatePath}`,
      stepCount: 1, thinkingSnippet: `分析 ${image}`,
      recentSteps: [{ at: 1, kind: 'tool', summary: `处理 ${file}`, detail: `项目 ${privatePath}` }],
      filesRead: [privatePath], filesWritten: [],
    }, state, [project]);
    expect(activity).toMatchObject({ summary: '读取 [本机路径]', thinkingSnippet: '分析 [图片附件: 1-12345678-截图.png]',
      recentSteps: [{ summary: '处理 [文件附件: 2-12345678-日志.txt]', detail: '项目 [本机路径]' }], filesRead: ['index.ts'] });
    expect(sanitizeSessionForMobile({ id: 's', taskId: 't', agent: 'fake', nativeSessionId: null, status: 'idle',
      statusSince: 1, startedAt: 1, cols: 100, rows: 30, exitCode: null,
      transcriptPath: privatePath, terminalDraftSeq: 9, hasTerminalDraft: true,
    })).toEqual({ id: 's', taskId: 't', agent: 'fake', nativeSessionId: null, status: 'idle',
      statusSince: 1, startedAt: 1, cols: 100, rows: 30, exitCode: null, hasTerminalDraft: true });
  });

  it('guards feedback during session replacement and replays accepted desktop messages once', async () => {
    const { repo, mainPort, sessions, store } = await bootApp();
    const origin = `http://127.0.0.1:${mainPort}`;
    const post = (pathname: string, body: unknown) => fetch(`${origin}${pathname}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const project = await (await post('/api/projects', { name: 'P', path: repo })).json() as { id: string };
    const created = await (await post('/api/tasks', { projectId: project.id, agent: 'fake', title: 'Task' })).json() as { task: { id: string }; session: { id: string } };
    const feedbackPath = `/api/tasks/${created.task.id}/feedback`;
    const enqueue = vi.spyOn(sessions, 'enqueue');
    const body = { text: 'only once', mode: 'same', expectedSessionId: created.session.id, clientMsgId: 'one-message' };
    const first = await post(feedbackPath, body);
    expect(first.status).toBe(200);
    const accepted = await first.json();
    expect(await (await post(feedbackPath, body)).json()).toEqual(accepted);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(store.cards().filter(card => card.kind === 'feedback')).toHaveLength(1);

    let finish!: (value: string | null) => void;
    const generate = vi.spyOn(handoff, 'generateCard').mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const switching = post(`/api/tasks/${created.task.id}/switch`, { agent: 'fake' });
    await vi.waitFor(() => expect(generate).toHaveBeenCalled());
    try {
      const rejected = await post(feedbackPath, { ...body, clientMsgId: 'second-message' });
      expect(rejected.status).toBe(409);
      expect(await rejected.json()).toMatchObject({ code: 'switching' });
    } finally {
      finish(null);
    }
    const swRes = await switching;
    expect(swRes.status).toBe(200);
    const swJson = await swRes.json() as { card?: { body?: string } };
    expect(swJson.card?.body ?? '').toContain('only once');
    const stale = await post(feedbackPath, { ...body, clientMsgId: 'second-message' });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: 'session-changed' });
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('enforces pairing security, anti-brute-force, zero-loopback auth bypass, route cropping, zero resize, and instant WS revocation', async () => {
    const { tmp, repo, mainPort, sessions, store, app } = await bootApp();
    const baseMain = `http://127.0.0.1:${mainPort}`;

    // Create a desktop project + task first.
    const projRes = await fetch(`${baseMain}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'DemoProj', path: repo }),
    });
    expect(projRes.status).toBe(200);
    const project = (await projRes.json()) as { id: string; path: string };

    const taskRes = await fetch(`${baseMain}/api/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projectId: project.id, agent: 'fake', title: '初始任务', cols: 118, rows: 44 }),
    });
    expect(taskRes.status).toBe(200);
    const createdTask = (await taskRes.json()) as { task: { id: string }; session: { id: string; cols: number; rows: number } };

    // Enable mobile gateway on 47801 (ephemeral).
    const enableRes = await fetch(`${baseMain}/api/mobile/admin/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true, lanEnabled: false }),
    });
    expect(enableRes.status).toBe(200);
    const st = (await enableRes.json()) as MobileAdminStatus;
    expect(st.listening).toBe(true);
    expect(st.listenHost).toBe('127.0.0.1');
    const mobPort = st.actualPort!;
    expect(mobPort).toBeGreaterThan(0);
    const mobOrigin = `http://127.0.0.1:${mobPort}`;

    // 1) Security checks BEFORE pairing:
    // - Loopback + X-Forwarded-For MUST NOT bypass auth!
    const unauthState = await rawHttp(mobPort, 'GET', '/api/state', {
      host: `127.0.0.1:${mobPort}`,
      'x-forwarded-for': '127.0.0.1',
    });
    expect(unauthState.status).toBe(401);

    // - Spoofed Host -> 403
    const badHost = await rawHttp(mobPort, 'GET', '/api/state', { host: 'evil.example.com' });
    expect(badHost.status).toBe(403);

    // - Admin endpoints on mobile port -> 403
    const adminOnMob = await rawHttp(mobPort, 'POST', '/api/mobile/admin/pair/start', {
      host: `127.0.0.1:${mobPort}`,
      origin: mobOrigin,
      'x-shoal-mobile': '1',
      'content-type': 'application/json',
    }, '{}');
    expect(adminOnMob.status).toBe(403);

    // - Unauthenticated WebSocket upgrade -> non-101 failure
    await expect(new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${mobPort}/ws`, { headers: { origin: mobOrigin } });
      ws.on('open', () => { ws.close(); resolve(); });
      ws.on('unexpected-response', (_req, res) => reject(new Error(`status:${res.statusCode}`)));
      ws.on('error', reject);
    })).rejects.toThrow('status:401');

    // 2) Start pairing & test 3-wrong-PIN brute-force lockout:
    const pairStart1 = (await (await fetch(`${baseMain}/api/mobile/admin/pair/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })).json()) as MobileAdminStatus;
    const tok1 = pairStart1.activePair!.pairUrl.split('#pair=')[1];
    expect(tok1).toBeTruthy();

    // Missing X-Shoal-Mobile CSRF header -> 403
    const noCsrfClaim = await fetch(`${mobOrigin}/api/mobile/pair/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pairToken: tok1 }),
    });
    expect(noCsrfClaim.status).toBe(403);

    const claim1Res = await fetch(`${mobOrigin}/api/mobile/pair/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-shoal-mobile': '1' },
      body: JSON.stringify({ pairToken: tok1, deviceName: 'Pixel 9' }),
    });
    expect(claim1Res.status).toBe(200);
    const claim1 = (await claim1Res.json()) as MobilePairClaimResult;
    expect(claim1.code).toMatch(/^\d{6}$/);

    // Admin view MUST NEVER leak the 6-digit PIN!
    const adminPoll = (await (await fetch(`${baseMain}/api/mobile/admin/status`)).json()) as MobileAdminStatus;
    expect(JSON.stringify(adminPoll.activePair)).not.toContain(claim1.code);

    // Re-claiming same token fails
    const reclaim = await fetch(`${mobOrigin}/api/mobile/pair/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-shoal-mobile': '1' },
      body: JSON.stringify({ pairToken: tok1 }),
    });
    expect(reclaim.status).toBe(400);

    // 3 wrong PIN guesses lock out & destroy challenge
    for (let i = 0; i < 3; i++) {
      const badCode = claim1.code === '000000' ? '111111' : '000000';
      const r = await fetch(`${baseMain}/api/mobile/admin/pair/approve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: badCode }),
      });
      expect(r.status).toBe(i === 2 ? 410 : 400);
    }
    const redeemDead = await fetch(`${mobOrigin}/api/mobile/pair/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-shoal-mobile': '1' },
      body: JSON.stringify({ claimId: claim1.claimId, claimSecret: claim1.claimSecret }),
    });
    expect(redeemDead.status).toBe(410);
    expect(await redeemDead.json()).toMatchObject({ code: 'pair-expired' });

    // 3) Happy-path pairing: start -> claim -> approve with exact PIN -> redeem cookie
    const pairStart2 = (await (await fetch(`${baseMain}/api/mobile/admin/pair/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })).json()) as MobileAdminStatus;
    const tok2 = pairStart2.activePair!.pairUrl.split('#pair=')[1];
    const claim2 = (await (await fetch(`${mobOrigin}/api/mobile/pair/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-shoal-mobile': '1' },
      body: JSON.stringify({ pairToken: tok2, deviceName: 'Pixel 9 Pro' }),
    })).json()) as MobilePairClaimResult;

    const appRes = await fetch(`${baseMain}/api/mobile/admin/pair/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: claim2.code }),
    });
    expect(appRes.status).toBe(200);

    const redeemOk = await fetch(`${mobOrigin}/api/mobile/pair/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-shoal-mobile': '1' },
      body: JSON.stringify({ claimId: claim2.claimId, claimSecret: claim2.claimSecret }),
    });
    expect(redeemOk.status).toBe(200);
    const setCookie = redeemOk.headers.get('set-cookie') ?? '';
    // The phone may never see that response: its next poll gets the same approval; a wrong secret is told apart.
    const redeemAgain = await fetch(`${mobOrigin}/api/mobile/pair/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-shoal-mobile': '1' },
      body: JSON.stringify({ claimId: claim2.claimId, claimSecret: claim2.claimSecret }),
    });
    expect(redeemAgain.status).toBe(200);
    expect((redeemAgain.headers.get('set-cookie') ?? '').split(';')[0]).toBe(setCookie.split(';')[0]);
    const redeemWrong = await fetch(`${mobOrigin}/api/mobile/pair/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-shoal-mobile': '1' },
      body: JSON.stringify({ claimId: claim2.claimId, claimSecret: 'not-the-secret' }),
    });
    expect(redeemWrong.status).toBe(403);
    expect(await redeemWrong.json()).toMatchObject({ code: 'pair-mismatch' });
    expect(setCookie).toContain('shoal_mobile=');
    expect(setCookie).toContain('HttpOnly');
    const cookiePair = setCookie.split(';')[0];
    const rawDeviceToken = cookiePair.split('.')[1];

    // Verify mobile.json on disk stores SHA-256 hash ONLY, never raw token!
    const mobileDiskRaw = fs.readFileSync(path.join(tmp, 'mobile.json'), 'utf8');
    expect(mobileDiskRaw).not.toContain(rawDeviceToken);
    expect(mobileDiskRaw).toContain(crypto.createHash('sha256').update(rawDeviceToken).digest('hex'));

    // 4) Authenticated mobile requests: verify path sanitization & dangerous route cropping (403):
    const mobStateRes = await fetch(`${mobOrigin}/api/state`, { headers: { cookie: cookiePair } });
    expect(mobStateRes.status).toBe(200);
    const mobState = (await mobStateRes.json()) as Snapshot;
    expect(mobState.projects[0].path).toBe('');
    expect(mobState.sessions[0].transcriptPath).toBeUndefined();

    for (const [m, p] of [
      ['GET', '/api/dirs'],
      ['POST', '/api/shutdown'],
      ['POST', '/api/open'],
      ['GET', '/api/local-media?path=C:/x.png'],
      ['HEAD', '/api/local-media?path=C:/x.png'],
      ['POST', '/api/clipboard/files'],
      ['POST', '/api/clipboard/image'],
      ['POST', '/api/attachments/file'],
      ['GET', '/api/usage'],
      ['GET', '/api/usage?scope=all'],
      ['GET', '/api/usage/heatmap?scope=all'],
      ['GET', '/api/usage/day?day=2026-12-20&scope=all'],
      ['POST', '/api/usage/rescan'],
      ['GET', `/api/projects/${project.id}/files`],
      ['GET', `/api/projects/${project.id}/ignored-files?q=env`],
      ['PUT', `/api/projects/${project.id}/file`],
      ['POST', `/api/projects/${project.id}/discard`],
      ['POST', `/api/projects/${project.id}/fs/create`],
      ['POST', `/api/projects/${project.id}/fs/rename`],
      ['POST', `/api/projects/${project.id}/fs/delete`],
      ['POST', `/api/projects/${project.id}/fs/paste`],
      ['DELETE', `/api/tasks/${createdTask.task.id}`],
      ['PATCH', `/api/projects/${project.id}`],
      ['DELETE', `/api/projects/${project.id}`],
    ] as const) {
      const blocked = await fetch(`${mobOrigin}${p}`, {
        method: m,
        headers: { cookie: cookiePair, 'content-type': 'application/json', 'x-shoal-mobile': '1' },
        body: m === 'GET' || m === 'HEAD' ? undefined : '{}',
      });
      expect(blocked.status, `${m} ${p} should be forbidden on mobile`).toBe(403);
    }

    // Attachment upload returns basename only; feedback resolves it server-side & enforces 120x40 default cols/rows
    const uploadRes = await fetch(`${mobOrigin}/api/attachments`, {
      method: 'POST',
      headers: { cookie: cookiePair, 'content-type': 'image/png', 'x-shoal-mobile': '1' },
      body: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    });
    expect(uploadRes.status).toBe(200);
    const upJson = (await uploadRes.json()) as { name?: string; path?: string };
    expect(upJson.name).toMatch(/^\d+-[0-9a-f]{8}\.png$/);
    expect(upJson.path).toBeUndefined();

    // Mobile feedback MUST reject desktop-only local filePaths with 403!
    const badPathFb = await fetch(`${mobOrigin}/api/tasks/${createdTask.task.id}/feedback`, {
      method: 'POST',
      headers: { cookie: cookiePair, 'content-type': 'application/json', 'x-shoal-mobile': '1' },
      body: JSON.stringify({ text: 'probe', mode: 'same', filePaths: [tmp] }),
    });
    expect(badPathFb.status).toBe(403);

    // Send mobile feedback with attachment -> desktop PTY cols/rows stay intact, disk paths are scrubbed
    const fbRes = await fetch(`${mobOrigin}/api/tasks/${createdTask.task.id}/feedback`, {
      method: 'POST',
      headers: { cookie: cookiePair, 'content-type': 'application/json', 'x-shoal-mobile': '1' },
      body: JSON.stringify({ text: '看图定位问题', mode: 'same', attachments: [upJson.name] }),
    });
    expect(fbRes.status).toBe(200);
    const fbJson = (await fbRes.json()) as { card: { body: string }; session: { cols: number; rows: number } };
    expect(fbJson.card.body).toContain(`[图片附件: ${upJson.name}]`);
    expect(fbJson.card.body).not.toContain(tmp);
    expect(sessions.list().find(s => s.id === createdTask.session.id)?.cols).toBe(118);

    // Record a transcriptPath via /hook -> /api/mobile/tasks/:id/conversation reads transcript on server
    const transcriptFile = path.join(tmp, 'fake-transcript.jsonl');
    fs.writeFileSync(
      transcriptFile,
      [
        JSON.stringify({ role: 'user', text: '转写内用户需求' }),
        JSON.stringify({ role: 'assistant', text: '转写内回复内容' }),
      ].join('\n'),
    );
    const hookRes = await fetch(`${baseMain}/hook`, {
      method: 'POST',
      headers: { authorization: 'Bearer hook-tok', 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: createdTask.session.id,
        agent: 'fake',
        event: 'Stop',
        at: Date.now(),
        payload: { transcript_path: transcriptFile },
      }),
    });
    expect(hookRes.status).toBe(204);

    const convRes = await fetch(`${mobOrigin}/api/mobile/tasks/${createdTask.task.id}/conversation`, {
      headers: { cookie: cookiePair },
    });
    expect(convRes.status).toBe(200);
    const conv = (await convRes.json()) as TaskConversationResponse;
    expect(conv.items.some(i => i.kind === 'assistant' && i.text.includes('转写内回复内容'))).toBe(true);
    expect(conv.items.some(i => i.kind === 'user' && i.text.includes(`[图片附件: ${upJson.name}]`))).toBe(true);
    expect(JSON.stringify(conv)).not.toContain(tmp);

    // Mobile full-text task search requires cookie auth, hits transcripts, scrubs local paths, and resists path-oracle probes
    const unauthSearch = await fetch(`${mobOrigin}/api/mobile/tasks/search?q=${encodeURIComponent('转写内回复内容')}`);
    expect(unauthSearch.status).toBe(401);
    const searchRes = await fetch(`${mobOrigin}/api/mobile/tasks/search?q=${encodeURIComponent('转写内回复内容')}`, {
      headers: { cookie: cookiePair },
    });
    expect(searchRes.status).toBe(200);
    const searchJson = (await searchRes.json()) as { hits: { taskId: string; source: string; snippet: string }[] };
    expect(searchJson.hits.some(h => h.taskId === createdTask.task.id && h.source === 'transcript')).toBe(true);
    expect(JSON.stringify(searchJson)).not.toContain(tmp);
    const oracleRes = await fetch(`${mobOrigin}/api/mobile/tasks/search?q=${encodeURIComponent(path.basename(tmp))}`, {
      headers: { cookie: cookiePair },
    });
    expect(oracleRes.status).toBe(200);
    const oracleJson = (await oracleRes.json()) as { hits: { taskId: string }[] };
    expect(oracleJson.hits).toHaveLength(0);

    // After feedback card + state update, GET /api/state still scrubs disk paths everywhere
    const mobState2 = (await (await fetch(`${mobOrigin}/api/state`, { headers: { cookie: cookiePair } })).json()) as Snapshot;
    expect(JSON.stringify(mobState2.cards)).not.toContain(tmp);

    // Inject a custom-drive project + task outside homedir/tmpdir so WS initial snapshot must scrub via getExtraDirs().
    // POSIX has no drive letters: /Volumes is outside homedir/tmpdir and not covered by the generic path pattern either.
    const customRoot = process.platform === 'win32' ? 'Z:\\secret-enterprise-repo' : '/Volumes/secret-enterprise-repo';
    const customSep = process.platform === 'win32' ? '\\' : '/';
    store.addProject({ id: 'p-custom-drive', name: 'CustomDriveProj', path: customRoot, createdAt: 2 });
    store.addTask({
      id: 't-custom-drive',
      projectId: 'p-custom-drive',
      title: '盘符脱敏',
      titleAuto: false,
      color: '#90b5dc',
      prompt: `读取（${customRoot}${customSep}config.yaml）并检查`,
      agent: 'fake',
      phase: 'active',
      phaseSince: 2,
      sessionId: null,
      createdAt: 2,
    });

    // 5) WebSocket connection: no replays on connect, resize ignored, watch-term works, revoke disconnects immediately!
    const resizeSpy = vi.spyOn(sessions, 'resize');
    const inputSpy = vi.spyOn(sessions, 'input').mockImplementation(() => {});
    const msgs: ServerMsg[] = [];
    let clientWs!: WebSocket;
    const wsClosed = new Promise<{ code: number }>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${mobPort}/ws`, {
        headers: { cookie: cookiePair, origin: mobOrigin },
      });
      clientWs = ws;
      ws.on('message', data => {
        const msg = JSON.parse(data.toString()) as ServerMsg;
        msgs.push(msg);
      });
      ws.on('close', code => resolve({ code }));
    });

    await vi.waitFor(() => expect(msgs.some(m => m.t === 'snapshot')).toBe(true));
    const initSnap = msgs.find((m): m is Extract<ServerMsg, { t: 'snapshot' }> => m.t === 'snapshot')!;
    expect(JSON.stringify(initSnap.state)).not.toContain('secret-enterprise-repo');
    expect(initSnap.state.projects.find(p => p.id === 'p-custom-drive')?.path).toBe('');
    expect(initSnap.state.tasks.find(t => t.id === 't-custom-drive')?.prompt).toBe('读取（[本机路径]）并检查');
    await new Promise(r => setTimeout(r, 60));
    expect(msgs.filter(m => m.t === 'replay')).toHaveLength(0);

    clientWs.send(JSON.stringify({ t: 'resize', id: createdTask.session.id, cols: 38, rows: 20 }));
    const termKey = (id: string, data: string) => clientWs.send(JSON.stringify({ t: 'term-key', id, d: data }));
    termKey(createdTask.session.id, 'y');
    clientWs.send(JSON.stringify({ t: 'watch-term', id: createdTask.session.id }));
    termKey('other-session', 'y');
    termKey(createdTask.session.id, 'yn');
    termKey(createdTask.session.id, '\x1b[A');
    clientWs.send(JSON.stringify({ t: 'ping', ts: 12345 }));
    await vi.waitFor(() => expect(msgs.some(m => m.t === 'pong')).toBe(true));
    await new Promise(r => setTimeout(r, 60));
    expect(resizeSpy).not.toHaveBeenCalled();
    expect(inputSpy.mock.calls).toEqual([[createdTask.session.id, '\x1b[A', { fromMobile: true }]]);

    // Revoke device on desktop -> mobile WS gets 'revoked' and closes cleanly
    const devices = (await (await fetch(`${baseMain}/api/mobile/admin/status`)).json()) as MobileAdminStatus;
    const revRes = await fetch(`${baseMain}/api/mobile/admin/devices/${devices.devices[0].id}`, { method: 'DELETE' });
    expect(revRes.status).toBe(200);

    const closed = await wsClosed;
    expect(closed.code).toBe(4001);
    expect(msgs.some(m => m.t === 'revoked')).toBe(true);

    // Subsequent HTTP call with revoked cookie -> 401
    const afterRevoke = await fetch(`${mobOrigin}/api/state`, { headers: { cookie: cookiePair } });
    expect(afterRevoke.status).toBe(401);
  });

  async function pairPhone(baseMain: string) {
    const st = (await (await fetch(`${baseMain}/api/mobile/admin/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true, lanEnabled: false }),
    })).json()) as MobileAdminStatus;
    const mobOrigin = `http://127.0.0.1:${st.actualPort}`;
    const start = (await (await fetch(`${baseMain}/api/mobile/admin/pair/start`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    })).json()) as MobileAdminStatus;
    const claim = (await (await fetch(`${mobOrigin}/api/mobile/pair/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-shoal-mobile': '1' },
      body: JSON.stringify({ pairToken: start.activePair!.pairUrl.split('#pair=')[1], deviceName: 'Pixel' }),
    })).json()) as MobilePairClaimResult;
    await fetch(`${baseMain}/api/mobile/admin/pair/approve`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: claim.code }),
    });
    const redeem = await fetch(`${mobOrigin}/api/mobile/pair/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-shoal-mobile': '1' },
      body: JSON.stringify({ claimId: claim.claimId, claimSecret: claim.claimSecret }),
    });
    const cookie = (redeem.headers.get('set-cookie') ?? '').split(';')[0];
    const call = (method: string, p: string, body?: unknown) => fetch(`${mobOrigin}${p}`, {
      method,
      headers: { cookie, 'content-type': 'application/json', 'x-shoal-mobile': '1' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { call };
  }

  it('archives a task and cancels its delegated child through the mobile route', async () => {
    const { repo, mainPort, sessions, store } = await bootApp();
    const now = Date.now();
    store.addProject({ id: 'p', name: 'P', path: repo, createdAt: now });
    const base = { projectId: 'p', title: 'Task', prompt: '', titleAuto: false, color: '#fff', agent: 'fake' as const,
      createdAt: now, phase: 'active' as const, phaseSince: now };
    store.addTask({ ...base, id: 'parent', sessionId: 'parent-session' });
    store.addTask({ ...base, id: 'child', sessionId: 'child-session', delegation: {
      parentTaskId: 'parent', brief: 'A delegated task', round: 1, createdAt: now,
    } });
    const kill = vi.spyOn(sessions, 'kill');
    const { call } = await pairPhone(`http://127.0.0.1:${mainPort}`);
    const response = await call('POST', '/api/tasks/parent/archive', {});
    expect(response.status).toBe(200);
    expect(store.getTask('parent')?.phase).toBe('archived');
    expect(store.getTask('child')).toMatchObject({ phase: 'archived', delegation: { outcome: 'canceled' } });
    expect(kill.mock.calls).toEqual([['parent-session'], ['child-session']]);
  });

  async function waitFor<T>(fn: () => T | undefined | false, ms = 8000): Promise<T> {
    const until = Date.now() + ms;
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() > until) throw new Error('timed out');
      await new Promise(r => setTimeout(r, 25));
    }
  }

  it('delivers Enter once for the fake agent startup trust prompt', async () => {
    const { repo, mainPort, sessions } = await bootApp();
    const baseMain = `http://127.0.0.1:${mainPort}`;
    const projectRes = await fetch(`${baseMain}/api/projects`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'P', path: repo }),
    });
    expect(projectRes.status).toBe(200);
    const project = (await projectRes.json()) as { id: string };
    const taskRes = await fetch(`${baseMain}/api/tasks`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projectId: project.id, agent: 'fake', title: 'Trust', prompt: '[[trust]] after-trust', cols: 120, rows: 30 }),
    });
    expect(taskRes.status).toBe(200);
    const { task, session } = (await taskRes.json()) as { task: { id: string }; session: { id: string } };
    const { call } = await pairPhone(baseMain);
    await waitFor(() => sessions.replayOf(session.id)?.includes('Press Enter to continue'));
    const path = `/api/mobile/tasks/${task.id}`;
    const { prompt } = (await (await call('GET', `${path}/prompt`)).json()) as {
      prompt: { kind: string; keys: { data: string }[]; fingerprint: string; waitSeq: number };
    };
    expect(prompt.kind).toBe('confirm');
    expect(prompt.keys.map(key => key.data)).toEqual(['\r']);
    const answer = { fingerprint: prompt.fingerprint, waitSeq: prompt.waitSeq, data: '\r' };
    expect((await call('POST', `${path}/prompt-answer`, answer)).status).toBe(200);
    const repeated = await call('POST', `${path}/prompt-answer`, answer);
    expect(repeated.status).toBe(409);
    expect(await repeated.json()).toMatchObject({ code: 'stale' });
    await waitFor(() => sessions.replayOf(session.id)?.includes('> after-trust'));
    await waitFor(() => !sessions.promptWait(session.id));
  });

  it('answers a blocked prompt only while the same prompt waits, replays retried feedback, and binds approval to the round', async () => {
    const { repo, mainPort, sessions, store } = await bootApp();
    const baseMain = `http://127.0.0.1:${mainPort}`;
    const project = (await (await fetch(`${baseMain}/api/projects`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'P', path: repo }),
    })).json()) as { id: string };
    const created = (await (await fetch(`${baseMain}/api/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projectId: project.id, agent: 'fake', title: 't', cols: 100, rows: 30 }),
    })).json()) as { task: { id: string }; session: { id: string } };
    const taskId = created.task.id;
    const sid = created.session.id;
    const { call } = await pairPhone(baseMain);
    const promptPath = `/api/mobile/tasks/${taskId}/prompt`;
    const answerPath = `/api/mobile/tasks/${taskId}/prompt-answer`;
    const sessionOf = () => sessions.list().find(s => s.id === sid);

    expect(await (await call('GET', promptPath)).json()).toEqual({ prompt: null });

    await waitFor(() => sessions.replayOf(sid)?.includes('> '));
    sessions.input(sid, 'ask\r');
    await waitFor(() => sessionOf()?.blocked === 'permission');
    const { prompt } = (await (await call('GET', promptPath)).json()) as {
      prompt: { kind: string; lines: string[]; keys: { data: string }[]; fingerprint: string };
    };
    expect(prompt.kind).toBe('yn');
    expect(prompt.lines.at(-1)).toContain('Allow? (y/n)');
    expect(prompt.keys.map(k => k.data)).toEqual(['y', 'n']);

    expect((await call('POST', answerPath, { fingerprint: prompt.fingerprint, data: 'x' })).status).toBe(400);
    const wrongFp = await call('POST', answerPath, { fingerprint: 'nope', data: 'y' });
    expect(wrongFp.status).toBe(409);
    expect(await wrongFp.json()).toMatchObject({ code: 'stale' });

    // A double tap: the first answer clears the block, so the second no longer matches and writes nothing.
    const writes = vi.spyOn(sessions, 'input');
    const both = await Promise.all([0, 1].map(() => call('POST', answerPath, { fingerprint: prompt.fingerprint, data: 'y' })));
    expect(both.map(r => r.status).sort()).toEqual([200, 409]);
    expect(writes.mock.calls.filter(c => c[0] === sid && c[1] === 'y')).toHaveLength(1);
    writes.mockRestore();

    // The desktop answers while the phone's answer is being checked: the phone's answer is refused, not written.
    await waitFor(() => !sessionOf()?.blocked && sessionOf()?.status !== 'working');
    sessions.input(sid, 'ask\r');
    await waitFor(() => sessionOf()?.blocked === 'permission');
    const asked = ((await (await call('GET', promptPath)).json()) as { prompt: { fingerprint: string; waitSeq: number } }).prompt;
    const w0 = sessions.promptWait(sid)!;
    expect(asked.waitSeq).toBe(w0.waitSeq);
    expect(sessions.answerPrompt(sid, w0.waitSeq + 1, w0.outSeq, 'y')).toBe('stale');
    expect(sessions.answerPrompt(sid, w0.waitSeq, w0.outSeq - 1, 'y')).toBe('redrawn');
    const realWait = sessions.promptWait.bind(sessions);
    const wait = vi.spyOn(sessions, 'promptWait').mockImplementationOnce(id => {
      const w = realWait(id);
      queueMicrotask(() => sessions.input(sid, 'n'));
      return w;
    });
    const raceWrites = vi.spyOn(sessions, 'input');
    const raced = await call('POST', answerPath, { fingerprint: asked.fingerprint, waitSeq: asked.waitSeq, data: 'y' });
    expect(raced.status).toBe(409);
    // The wait itself moved on (someone answered): "already handled", not "look again".
    expect(await raced.json()).toMatchObject({ code: 'stale' });
    expect(raceWrites.mock.calls.filter(c => c[0] === sid && c[1] === 'y')).toHaveLength(0);
    raceWrites.mockRestore();
    wait.mockRestore();

    // Output lands while the screen renders, without any input: a different prompt now on screen is refused, the
    // same prompt redrawn is read again and answered once.
    await waitFor(() => !sessionOf()?.blocked && sessionOf()?.status !== 'working');
    sessions.input(sid, 'ask\r');
    await waitFor(() => sessionOf()?.blocked === 'permission');
    const live = (sessions as unknown as { live: Map<string, { outSeq: number; buf: string }> }).live.get(sid)!;
    const outputDuringRead = (change: () => void) => vi.spyOn(sessions, 'promptWait').mockImplementationOnce(id => {
      const w = realWait(id);
      queueMicrotask(change);
      return w;
    });
    const before = ((await (await call('GET', promptPath)).json()) as { prompt: { fingerprint: string; waitSeq: number } }).prompt;
    const swapWrites = vi.spyOn(sessions, 'input');
    const swapWait = outputDuringRead(() => {
      live.buf += '\r\nDelete everything? (y/n)';
      live.outSeq++;
    });
    const swapped = await call('POST', answerPath, { fingerprint: before.fingerprint, waitSeq: before.waitSeq, data: 'y' });
    expect(swapped.status).toBe(409);
    // Same wait, another screen: the prompt is still open and the phone is asked to look again.
    expect(await swapped.json()).toMatchObject({ code: 'changed' });
    expect(swapWrites.mock.calls.filter(c => c[0] === sid && c[1] === 'y')).toHaveLength(0);
    swapWait.mockRestore();
    const current = ((await (await call('GET', promptPath)).json()) as { prompt: { fingerprint: string } }).prompt;
    // A terminal that never stops redrawing: refused with its own code (the prompt is still open), nothing written.
    const busyWait = vi.spyOn(sessions, 'promptWait').mockImplementation(id => {
      const w = realWait(id);
      queueMicrotask(() => { live.outSeq++; });
      return w;
    });
    const busy = await call('POST', answerPath, { fingerprint: current.fingerprint, data: 'y' });
    expect(busy.status).toBe(409);
    expect(await busy.json()).toMatchObject({ code: 'redrawing' });
    expect(swapWrites.mock.calls.filter(c => c[0] === sid && c[1] === 'y')).toHaveLength(0);
    busyWait.mockRestore();
    const redrawWait = outputDuringRead(() => { live.outSeq++; });
    const redrawn = await call('POST', answerPath, { fingerprint: current.fingerprint, data: 'y' });
    expect(redrawn.status).toBe(200);
    expect(swapWrites.mock.calls.filter(c => c[0] === sid && c[1] === 'y')).toHaveLength(1);
    swapWrites.mockRestore();
    redrawWait.mockRestore();

    // The screen changes and the wait ends while the screen renders: "already handled", never "look again".
    await waitFor(() => !sessionOf()?.blocked && sessionOf()?.status !== 'working');
    sessions.input(sid, 'ask\r');
    await waitFor(() => sessionOf()?.blocked === 'permission');
    const ending = ((await (await call('GET', promptPath)).json()) as { prompt: { fingerprint: string; waitSeq: number } }).prompt;
    const endWrites = vi.spyOn(sessions, 'input');
    // The read already sees the new screen (so the fingerprint differs on the first attempt), and the desktop answers
    // before the refusal is worded.
    const endWait = vi.spyOn(sessions, 'promptWait').mockImplementationOnce(id => {
      const w = realWait(id)!;
      queueMicrotask(() => sessions.input(sid, 'n'));
      return { ...w, replay: `${w.replay ?? ''}\r\nDelete everything? (y/n)` };
    });
    const ended = await call('POST', answerPath, { fingerprint: ending.fingerprint, waitSeq: ending.waitSeq, data: 'y' });
    expect(ended.status).toBe(409);
    expect(await ended.json()).toMatchObject({ code: 'stale' });
    expect(endWrites.mock.calls.filter(c => c[0] === sid && c[1] === 'y')).toHaveLength(0);
    endWrites.mockRestore();
    endWait.mockRestore();

    // Feedback retried with the same clientMsgId is delivered once and answered with the first result.
    await waitFor(() => !sessionOf()?.blocked && sessionOf()?.status !== 'working');
    const fbPath = `/api/tasks/${taskId}/feedback`;
    expect((await call('POST', fbPath, { text: 'x', mode: 'same', clientMsgId: 'bad id!' })).status).toBe(400);
    const cardsBefore = store.cards().length;
    const first = (await (await call('POST', fbPath, { text: 'deliver once', mode: 'same', clientMsgId: 'retry-0001' })).json()) as { card: { id: string } };
    const again = (await (await call('POST', fbPath, { text: 'deliver once', mode: 'same', clientMsgId: 'retry-0001' })).json()) as { card: { id: string } };
    expect(again.card.id).toBe(first.card.id);
    expect(store.cards().length).toBe(cardsBefore + 1);

    // Approval only applies to the review round the phone saw.
    const t0 = store.getTask(taskId)!;
    store.updateTask({ ...t0, phase: 'review', phaseSince: 1000 });
    const stale = await call('POST', `/api/tasks/${taskId}/approve`, { phaseSince: 999 });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: 'stale-round' });
    expect((await call('POST', `/api/tasks/${taskId}/approve`, {})).status).toBe(409);
    const ok = await call('POST', `/api/tasks/${taskId}/approve`, { phaseSince: 1000 });
    expect(ok.status).toBe(200);
    expect(store.getTask(taskId)?.phase).toBe('approved');
    expect((await call('POST', `/api/tasks/${taskId}/approve`, { phaseSince: 1000 })).status).toBe(409);
  }, 30_000);

  it('rejects tunnel host requests without valid Cloudflare Access JWT when configured', async () => {
    const { mainPort } = await bootApp();
    const baseMain = `http://127.0.0.1:${mainPort}`;
    const cfgRes = await fetch(`${baseMain}/api/mobile/admin/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        lanEnabled: false,
        publicOrigin: 'https://shoal-test.example.com',
        cfAccessTeamDomain: 'shoal-team.cloudflareaccess.com',
        cfAccessAud: 'aud-secret-123',
      }),
    });
    expect(cfgRes.status).toBe(200);
    const st = (await cfgRes.json()) as MobileAdminStatus;
    const mobPort = st.actualPort!;

    // Accessing with the configured public tunnel Host without Cf-Access-Jwt-Assertion -> 403
    const denied = await rawHttp(mobPort, 'GET', '/api/mobile/session', {
      host: 'shoal-test.example.com',
      'cf-connecting-ip': '203.0.113.5',
      'cf-ray': 'ray-123',
    });
    expect(denied.status).toBe(403);
  });

  it('survives malformed URLs on both main and mobile HTTP/Upgrade servers with 400', async () => {
    const { mainPort } = await bootApp();
    const baseMain = `http://127.0.0.1:${mainPort}`;
    const cfg = (await (await fetch(`${baseMain}/api/mobile/admin/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    })).json()) as MobileAdminStatus;
    const mobPort = cfg.actualPort!;

    const rawSocket = (port: number, payload: string) =>
      new Promise<string>((resolve, reject) => {
        const sock = net.createConnection({ host: '127.0.0.1', port });
        let data = '';
        sock.setTimeout(3000);
        sock.on('connect', () => sock.write(payload));
        sock.on('data', chunk => { data += chunk.toString('utf8'); });
        sock.on('end', () => resolve(data));
        sock.on('timeout', () => { sock.destroy(); resolve(data); });
        sock.on('error', reject);
      });

    const badMobileHttp = await rawSocket(mobPort, `GET //[::1 HTTP/1.1\r\nHost: 127.0.0.1:${mobPort}\r\nConnection: close\r\n\r\n`);
    expect(badMobileHttp).toContain('400');

    const badMainHttp = await rawSocket(mainPort, `GET //[::1 HTTP/1.1\r\nHost: 127.0.0.1:${mainPort}\r\nConnection: close\r\n\r\n`);
    expect(badMainHttp).toContain('400');

    const badMobUpgrade = await rawSocket(
      mobPort,
      `GET //[::1 HTTP/1.1\r\nHost: 127.0.0.1:${mobPort}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
    );
    expect(badMobUpgrade).toContain('400 Bad Request');

    // Both servers keep running normally after malformed requests.
    const alive = await rawHttp(mobPort, 'GET', '/api/mobile/session', { host: `127.0.0.1:${mobPort}` });
    expect(alive.status).toBe(200);
  });

  it('scrubs lastPrompt, Chinese-bracketed paths, homedir transcript paths, and WorkspaceError messages while preserving attachment names', () => {
    const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-scrub-state-'));
    cleanups.push(async () => { fs.rmSync(tmpState, { recursive: true, force: true }); });
    const homeSecret = path.join(os.homedir(), '.claude', 'projects', 'demo', 'trace.jsonl');
    const noteSecret = path.join(os.homedir(), 'secret-notes', 'plan.md');
    // Outside homedir/tmpdir; host-shaped, since a drive path means nothing to path.resolve on POSIX.
    const customRoot = process.platform === 'win32' ? 'D:\\custom-secret-repo' : '/Volumes/custom-secret-repo';
    const customRepo = path.join(customRoot, 'src', 'index.ts');

    const sanitized = sanitizeTaskForMobile(
      {
        id: 't1',
        projectId: 'p1',
        title: '测试脱敏',
        titleAuto: false,
        color: '#90b5dc',
        prompt: `附图 ${path.join(tmpState, 'attachments', 'pic.png')}`,
        lastPrompt: `看(${noteSecret})，补充`,
        agent: 'claude',
        phase: 'active',
        phaseSince: 1,
        sessionId: null,
        createdAt: 1,
      },
      tmpState,
    );
    expect(sanitized.prompt).toContain('[图片附件: pic.png]');
    expect(sanitized.prompt).not.toContain(tmpState);
    expect(sanitized.lastPrompt).toBe('看([本机路径])，补充');
    expect(sanitized.lastPrompt).not.toContain(os.homedir());

    const sanitizedFullwidth = sanitizeTaskForMobile(
      { ...sanitized, prompt: `看（${noteSecret}）补充`, lastPrompt: `见「${noteSecret}」、补充` },
      tmpState,
    );
    expect(sanitizedFullwidth.prompt).toBe('看（[本机路径]）补充');
    expect(sanitizedFullwidth.lastPrompt).toBe('见「[本机路径]」、补充');

    const handoffScrubbed = scrubStatePaths(
      `完整对话记录在 ${homeSecret}。项目文件 ${customRepo}。`,
      tmpState,
      [customRoot],
    );
    expect(handoffScrubbed).toBe('完整对话记录在 [本机路径]。项目文件 [本机路径]。');

    const errScrubbed = scrubErrorForMobile('项目目录不存在：D:\\very-secret\\repo', tmpState);
    expect(errScrubbed).toBe('项目目录不存在：[本机路径]');

    // UNC shares: plain, JSON-escaped, device-prefixed, spaced and file:// forms
    for (const unc of [
      '\\\\nas-secret\\share\\repo',
      '\\\\\\\\nas-secret\\\\share\\\\repo',
      '\\\\?\\C:\\nas-secret\\repo',
      '\\\\nas-secret\\My Share\\repo',
      'file://nas-secret/share/repo',
      '//nas-secret/share/repo',
      '//nas-secret/My Share/repo',
      '//nas-secret/share/Case Acme-Unannounced',
      '\\\\nas-secret\\share\\客户 甲方 合同',
      'file://nas-secret/share/Case Acme-Unannounced',
      '\\\\nas-secret\\share\\Case, Acme-Unannounced\\contract.docx',
      '\\\\nas-secret\\share\\Case, Acme-Unannounced',
      '\\\\nas-secret\\share\\Acme (draft); v2 [final]\\contract.docx',
      '\\\\nas-secret\\share\\甲方，乙方（未公开）\\合同 终稿.docx',
      '\\\\nas-secret\\share\\甲方，乙方/state.json',
      '//nas-secret/share/Client\'s Deal, Acme/contract.docx',
      '\\\\?\\C:\\very-secret\\Case, Acme\\x.txt',
    ]) {
      expect(scrubErrorForMobile(`目录 ${unc}，不存在`, tmpState)).toBe('目录 [本机路径]，不存在');
      expect(scrubErrorForMobile(`目录:${unc}`, tmpState)).toBe('目录:[本机路径]');
    }
    for (const q of ['"', "'", '`']) {
      expect(scrubErrorForMobile(`open ${q}\\\\nas-secret\\share\\Client's Deal, Acme\\x.txt${q} failed`, tmpState)).toBe(`open ${q}[本机路径]${q} failed`);
    }
    // A registered directory that lives on a share must not shorten what gets hidden
    if (process.platform === 'win32') {
      const registered = '\\\\127.0.0.1\\shoal-no-such-share\\registered';
      for (const tail of ['', '\\Case Acme-Unannounced', '\\Case, Acme-Unannounced\\contract.docx']) {
        expect(scrubErrorForMobile(`读取 ${registered}${tail}，失败`, tmpState, [registered])).toBe('读取 [本机路径]，失败');
        expect(scrubStatePaths(`读取 ${registered}${tail}，失败`, tmpState, [registered])).toBe('读取 [本机路径]，失败');
      }
      // Its full-width punctuation belongs to the name
      const punctuated = '\\\\127.0.0.1\\shoal-no-such-share\\甲方，乙方（未公开）项目';
      for (const p of [punctuated, `${punctuated}\\合同`, `\\\\?\\${punctuated}`, `file:${punctuated.replaceAll('\\', '/')}`]) {
        expect(scrubErrorForMobile(`读取 ${p}，失败`, tmpState, [punctuated])).toBe('读取 [本机路径]，失败');
      }
      expect(scrubErrorForMobile(`读取 file:///${punctuated}，失败`, tmpState, [punctuated])).not.toMatch(/甲方|乙方|项目/);
      expect(scrubStatePaths(`read ${punctuated.slice(1).replaceAll('\\', '/')} not found`, tmpState, [punctuated])).toBe('read [本机路径] not found');
      for (const p of [`\\\\?\\UNC${punctuated.slice(1)}\\file.md`, `\\\\.\\UNC${punctuated.slice(1)}`]) {
        expect(scrubStatePaths(`读取 ${p}，失败`, tmpState, [punctuated])).toBe('读取 [本机路径]，失败');
      }
      expect(scrubErrorForMobile('读取 \\\\?\\C:\\very-secret\\repo\\Case Acme，失败', tmpState, ['C:\\very-secret\\repo'])).toBe('读取 [本机路径]，失败');
    }
    // Long slash runs must not stall the gateway (a quadratic scan takes over ten seconds here)
    const started = Date.now();
    for (const run of ['\\', '/']) scrubErrorForMobile(run.repeat(200_000), tmpState, ['\\\\127.0.0.1\\shoal-no-such-share\\registered']);
    expect(Date.now() - started).toBeLessThan(3000);
    // Local paths keep their own rules
    expect(scrubErrorForMobile('cwd C:\\\\very-secret\\\\repo, retry', tmpState)).toBe('cwd [本机路径], retry');
    expect(scrubErrorForMobile('打开 file:///home/very-secret/x, retry', tmpState)).toBe('打开 [本机路径], retry');
    const benign = '见 // 注释，正则 a\\\\b\\c，10\\20，a//b/c，s3://bucket/x';
    expect(scrubErrorForMobile(benign, tmpState)).toBe(benign);
    // An unquoted last segment with spaces is hidden to the end of the name
    for (const p of [
      'C:\\very-secret\\Case Acme X', 'C:\\very-secret\\case acme unannounced', 'C:\\very-secret\\Case (Acme) X', 'C:\\very-secret\\v1.2 Acme',
      'C:\\very-secret\\Smith & Acme', 'C:\\very-secret\\客户 甲方 合同', 'C:\\very-secret\\my 甲方草稿.docx', '/home/very-secret/Case Acme X',
      'file:///C:/very-secret/Case Acme X', 'D:\\proj\\app\\Case Acme X', 'pathC:\\very-secret\\Acme',
    ]) {
      const label = p.startsWith('path') ? 'path' : '';
      expect(scrubErrorForMobile(`读取 ${p}，失败`, tmpState, ['D:\\proj\\app'])).toBe(`读取 ${label}[本机路径]，失败`);
      expect(scrubErrorForMobile(`(${p}) 失败`, tmpState, ['D:\\proj\\app'])).toBe(`(${label}[本机路径]) 失败`);
    }
    // ...but prose, commands, URLs and other paths after it survive
    for (const rest of [' 不存在', ' 附近配置', ' && npm test', ' Acme&&npm test', ' https://example.com/a', ' | more', '\nnext line']) {
      expect(scrubErrorForMobile(`cd C:\\very-secret\\repo${rest}`, tmpState)).toBe(`cd [本机路径]${rest.replace(' Acme', '')}`);
    }
    expect(scrubErrorForMobile('比较 C:\\very-secret\\a D:\\very-secret\\b', tmpState)).toBe('比较 [本机路径] [本机路径]');
    if (process.platform === 'win32') expect(scrubErrorForMobile('cwd D:\\proj\\app not found', tmpState, ['D:\\proj\\app'])).toBe('cwd [本机路径] not found');
  });

  it('leaves web addresses readable on mobile without letting them carry local paths', () => {
    const tmpState = path.join(os.tmpdir(), 'shoal-url-scrub');
    for (const url of [
      'https://example.com/docs/a', 'http://example.com', 'wss://example.com/live', 'https:\\/\\/example.com\\/a',
      'https://example.com/home/a', 'https://example.com/en/tmp/b?x=1#y', '[文档](https://example.com/var/log)', 's3://bucket/x',
      'HTTPS://example.com/home/a', 'http://localhost:5173/docs/a?x=1', 'https://example.com/?next=https%3A%2F%2Fexample.org%2Fa',
      'https://example.com/%E6%96%87%E6%A1%A3?x=a.ts#L1', '（https://example.com/a）',
    ]) {
      expect(scrubErrorForMobile(`见 ${url} 说明`, tmpState)).toBe(`见 ${url} 说明`);
      const todo = projectTodoForMobile({ id: 't', title: `见 ${url} 说明` } as never, new Set(), t => scrubErrorForMobile(t, tmpState));
      expect(todo.title).toBe(`见 ${url} 说明`);
    }
    for (const leak of [
      'http://localhost:5173/home/very-secret/x', 'http://127.0.0.1:5173/@fs/C:/very-secret/x', 'https://example.com/@fs/home/very-secret/x',
      'https://example.com/?file=/home/very-secret/x', 'https://example.com/?file=C:\\very-secret\\x', 'https://example.com/a,/home/very-secret/x',
      'vscode://file/C:/very-secret/x', 'vscode://file/home/very-secret/x', 'D://very-secret/x',
      'http://0x7f000001:5173/home/very-secret/x', 'http://2130706433/home/very-secret/x', 'http://localhost:5173/@fs//server/share/very-secret/x',
      'vscode://file/c%3A/very-secret/x', 'https://example.com/?file=C%3A%5Cvery-secret', 'https://example.com/?file=%2Fhome%2Fvery-secret',
      'https://example.com/%40fs/home/very-secret/x', 'https://example.com/?file=%43%3A/very-secret/x', 'https://example.com/?file=%2F%68ome%2Fvery-secret',
      'https://example.com/?file=(/data/very-secret/x)', 'https://example.com/#(/data/very-secret/x)', 'https://example.com/?file=(%25%32%46data%25%32%46very-secret)', 'https://example.com/?file=~/data/very-secret/x',
      'https://example.com/?file=$HOME/data/very-secret', 'https://example.com/$HOME/data/very-secret', 'https://example.com/a/../data/very-secret', 'https://example.com/?file=../data/very-secret', 'https://example.com/a=/data/very-secret',
      'https://example.com%2Fhome%2Fvery-secret', 'https://example.com/a%2Fhome%2Fvery-secret', 'https://example.com%252Fdata%252Fvery-secret',
      'https://example.com/a%25%32%66data%25%32%66very-secret', 'https://example.com/?next=https://example.org%2Fdata%2Fvery-secret',
      'https://example.com/?next=https%3A%2F%2Fexample.org%252Fdata%252Fvery-secret', 'https://example.com/a%3Ff=/data/very-secret',
      'https://example.com/?file=/data/very-secret/x', 'https://example.com/#/very-secret', 'https://example.com/files/%2Fdata%2Fvery-secret',
      'https://example.com/?next=https%3A%2F%2Fexample.org%2F%3Ff%3D%2Fdata%2Fvery-secret', 'https://example.com/?f=%C4%2Fvery-secret',
      'https://example.com/?file=C%253A%255Cvery-secret', 'http://localhost:5173/?path=/data/very-secret', 'https://example.com/a//home/very-secret/x', 'https://example.com/?u=//server/share/very-secret',
    ]) {
      expect(scrubErrorForMobile(`见 ${leak}`, tmpState)).not.toContain('very-secret');
    }
    const started = Date.now();
    scrubErrorForMobile(`https://example.com${'/home/a'.repeat(30_000)}`, tmpState);
    scrubErrorForMobile('C:\\a\\b c d e '.repeat(20_000), tmpState);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('ignores spoofed CF-Connecting-IP when tunnel/Access verification is not enabled and enforces sockIp rate limit', async () => {
    const { mainPort } = await bootApp();
    const baseMain = `http://127.0.0.1:${mainPort}`;
    const cfg = (await (await fetch(`${baseMain}/api/mobile/admin/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        publicOrigin: 'https://shoal-spoof.example.com',
        tunnelEnabled: false,
        cfAccessTeamDomain: '',
        cfAccessAud: '',
      }),
    })).json()) as MobileAdminStatus;
    const mobPort = cfg.actualPort!;

    for (let i = 1; i <= 5; i += 1) {
      const failRes = await rawHttp(
        mobPort,
        'POST',
        '/api/mobile/pair/claim',
        {
          host: 'shoal-spoof.example.com',
          origin: 'https://shoal-spoof.example.com',
          'x-shoal-mobile': '1',
          'content-type': 'application/json',
          'cf-ray': `fake-ray-${i}`,
          'cf-connecting-ip': `203.0.113.${10 + i}`,
        },
        JSON.stringify({ pairToken: `bad-${i}` }),
      );
      expect(failRes.status).toBe(400);
    }

    const limitedRes = await rawHttp(
      mobPort,
      'POST',
      '/api/mobile/pair/claim',
      {
        host: 'shoal-spoof.example.com',
        origin: 'https://shoal-spoof.example.com',
        'x-shoal-mobile': '1',
        'content-type': 'application/json',
        'cf-ray': 'fake-ray-6',
        'cf-connecting-ip': '203.0.113.99',
      },
      JSON.stringify({ pairToken: 'bad-6' }),
    );
    expect(limitedRes.status).toBe(429);
  });

  it('infers tunnelMode backward-compatibly, rejects SSRF webhooks, and masks Telegram tokens', async () => {
    // 1) Legacy mobile.json without tunnelMode but with publicOrigin/token infers 'named'.
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-mob-legacy-'));
    cleanups.push(async () => {
      fs.rmSync(legacyDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
    });
    fs.writeFileSync(
      path.join(legacyDir, 'mobile.json'),
      JSON.stringify({
        version: 1,
        config: {
          enabled: false,
          lanEnabled: false,
          keepAwake: false,
          publicOrigin: 'https://legacy.example.com',
          tunnelEnabled: false,
          tunnelToken: 'eyJhIjoiYWJjZGVmZ2hpamsiLCJ0IjoidHVubmVsIn0=',
        },
        devices: [],
      }),
    );
    const legacyPort = await getFreePort();
    const legacySessions = new SessionManager({ port: legacyPort, token: 'tok', stateDir: legacyDir });
    const legacyStore = createFileStore(path.join(legacyDir, 'state.json'));
    const legacyUsage = createUsage({
      stateDir: legacyDir,
      source: { sessions: () => legacySessions.list(), tasks: () => legacyStore.tasks(), projects: () => legacyStore.projects() },
    });
    const legacyApp = createApp({
      port: legacyPort,
      mobilePort: 0,
      token: 'tok',
      store: legacyStore,
      sessions: legacySessions,
      stateDir: legacyDir,
      usage: legacyUsage,
    });
    await new Promise<void>(resolve => legacyApp.server.listen(legacyPort, '127.0.0.1', resolve));
    await legacyApp.mobile.ready();
    cleanups.push(async () => {
      await legacyApp.mobile.close();
      await legacySessions.killAll();
      await new Promise<void>(resolve => legacyApp.server.close(() => resolve()));
    });
    expect(legacyApp.mobile.adminStatus().config.tunnelMode).toBe('named');

    // 2) Fresh mobile.json defaults to 'quick', validates webhooks against SSRF, and masks Telegram token.
    const { mainPort } = await bootApp();
    const baseMain = `http://127.0.0.1:${mainPort}`;
    const initSt = (await (await fetch(`${baseMain}/api/mobile/admin/status`)).json()) as MobileAdminStatus;
    expect(initSt.config.tunnelMode).toBe('quick');

    // Turn off fake-agent bypass briefly when testing real SSRF gate on config update.
    process.env.WORKBENCH_FAKE_AGENT = '0';
    const badHookRes = await fetch(`${baseMain}/api/mobile/admin/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ feishuWebhookUrl: 'https://192.168.1.20/hook' }),
    });
    expect(badHookRes.status).toBe(400);

    const tgRes = await fetch(`${baseMain}/api/mobile/admin/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tunnelMode: 'named',
        feishuWebhookUrl: 'https://api.telegram.org/bot998877:SECRET_TOKEN/sendMessage?chat_id=-1001234',
      }),
    });
    expect(tgRes.status).toBe(200);
    const tgSt = (await tgRes.json()) as MobileAdminStatus;
    expect(tgSt.config.tunnelMode).toBe('named');
    expect(tgSt.config.feishuWebhookUrlMasked).toBe('https://api.telegram.org/bot****/sendMessage');
    expect(JSON.stringify(tgSt)).not.toContain('SECRET_TOKEN');

    // Half-configured Cloudflare Access (domain without AUD, or AUD without domain) must fail 400.
    const halfDomainRes = await fetch(`${baseMain}/api/mobile/admin/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cfAccessTeamDomain: 'team-x', cfAccessAud: '' }),
    });
    expect(halfDomainRes.status).toBe(400);

    const halfAudRes = await fetch(`${baseMain}/api/mobile/admin/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cfAccessTeamDomain: '', cfAccessAud: 'aud-only' }),
    });
    expect(halfAudRes.status).toBe(400);

    // Corrupted field types in hand-edited mobile.json degrade cleanly without crashing.
    const corruptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-mob-corrupt-'));
    cleanups.push(async () => {
      fs.rmSync(corruptDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
    });
    fs.writeFileSync(
      path.join(corruptDir, 'mobile.json'),
      JSON.stringify({ version: 1, config: { enabled: 'yes', tunnelToken: 12345, publicOrigin: null } }),
    );
    const corruptPort = await getFreePort();
    const corruptSessions = new SessionManager({ port: corruptPort, token: 'tok', stateDir: corruptDir });
    const corruptStore = createFileStore(path.join(corruptDir, 'state.json'));
    const corruptUsage = createUsage({
      stateDir: corruptDir,
      source: { sessions: () => corruptSessions.list(), tasks: () => corruptStore.tasks(), projects: () => corruptStore.projects() },
    });
    const corruptApp = createApp({
      port: corruptPort,
      mobilePort: 0,
      token: 'tok',
      store: corruptStore,
      sessions: corruptSessions,
      stateDir: corruptDir,
      usage: corruptUsage,
    });
    await new Promise<void>(resolve => corruptApp.server.listen(corruptPort, '127.0.0.1', resolve));
    await corruptApp.mobile.ready();
    cleanups.push(async () => {
      await corruptApp.mobile.close();
      await corruptSessions.killAll();
      await new Promise<void>(resolve => corruptApp.server.close(() => resolve()));
    });
    expect(corruptApp.mobile.adminStatus().config.enabled).toBe(false);
    expect(corruptApp.mobile.adminStatus().config.tunnelMode).toBe('quick');
  });
});
