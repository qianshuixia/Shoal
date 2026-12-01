import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from './http.ts';
import { openLocalMedia } from './localMedia.ts';
import { sendRawPreview } from './raw-stream.ts';
import { SessionManager } from './sessions.ts';
import { createMemoryStore } from './store.ts';
import { createUsage } from './usage.ts';
import { deleteFsEntry, WorkspaceError } from './workspace.ts';

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address() as net.AddressInfo;
      s.close(() => resolve(addr.port));
    });
    s.on('error', reject);
  });
}

const dirs: string[] = [];
function mkTempDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-local-media-'));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length) {
    fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

function expectErr(fn: () => unknown): WorkspaceError {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(WorkspaceError);
    return e as WorkspaceError;
  }
  throw new Error('expected WorkspaceError');
}

describe('openLocalMedia', () => {
  it('opens local image, video, and audio files including file:// URIs and CJK/space names', () => {
    const dir = mkTempDir();
    const img = path.join(dir, '生成 图 1.png');
    const vid = path.join(dir, 'demo.mp4');
    const aud = path.join(dir, 'voice.mp3');
    fs.writeFileSync(img, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
    fs.writeFileSync(vid, Buffer.from('0123456789abcdef'));
    fs.writeFileSync(aud, Buffer.from('ID3audio'));

    const a = openLocalMedia(img);
    try {
      expect(a.kind).toBe('image');
      expect(a.mime).toBe('image/png');
      expect(a.size).toBe(8);
      expect(a.etag).toMatch(/^"[0-9a-f]+-[0-9a-f]+"$/);
    } finally {
      fs.closeSync(a.fd);
    }

    const fromUri = openLocalMedia(pathToFileURL(img).href);
    try {
      expect(fromUri.absPath).toBe(a.absPath);
    } finally {
      fs.closeSync(fromUri.fd);
    }

    const b = openLocalMedia(vid);
    try {
      expect(b.kind).toBe('video');
      expect(b.mime).toBe('video/mp4');
    } finally {
      fs.closeSync(b.fd);
    }

    const c = openLocalMedia(aud);
    try {
      expect(c.kind).toBe('audio');
      expect(c.mime).toBe('audio/mpeg');
    } finally {
      fs.closeSync(c.fd);
    }
  });

  it('changes etag when a file is overwritten in place', () => {
    const dir = mkTempDir();
    const img = path.join(dir, 'edit.png');
    fs.writeFileSync(img, Buffer.from('v1-bytes'));
    const first = openLocalMedia(img);
    fs.closeSync(first.fd);

    fs.writeFileSync(img, Buffer.from('v2-bytes-longer'));
    const second = openLocalMedia(img);
    fs.closeSync(second.fd);

    expect(second.etag).not.toBe(first.etag);
  });

  it('rejects non-media files (including PDF, text, exe), directories, UNC, remote URIs, and missing paths', () => {
    const dir = mkTempDir();
    const pdf = path.join(dir, 'doc.pdf');
    const txt = path.join(dir, 'note.txt');
    fs.writeFileSync(pdf, '%PDF-1.4');
    fs.writeFileSync(txt, 'hello');

    expect(expectErr(() => openLocalMedia('')).status).toBe(400);
    expect(expectErr(() => openLocalMedia('relative/a.png')).status).toBe(400);
    expect(expectErr(() => openLocalMedia('\\\\server\\share\\a.png')).status).toBe(400);
    expect(expectErr(() => openLocalMedia('file://evil.example/a.png')).status).toBe(400);
    expect(expectErr(() => openLocalMedia(path.join(dir, 'missing.png'))).status).toBe(404);
    expect(expectErr(() => openLocalMedia(pdf)).status).toBe(415);
    expect(expectErr(() => openLocalMedia(txt)).status).toBe(415);
    expect(expectErr(() => openLocalMedia(dir)).status).toBe(415);
    if (process.platform === 'win32') {
      const adsPath = `${txt}:hidden.png`;
      try {
        fs.writeFileSync(adsPath, 'ads');
        expect(expectErr(() => openLocalMedia(adsPath)).status).toBe(400);
      } catch {
        // Non-NTFS volumes cannot create alternate data streams; nonexistent ADS still fails cleanly with 404.
        expect(expectErr(() => openLocalMedia(adsPath)).status).toBe(404);
      }
    }
  });

  it('streams ETag, 304 Not Modified, HEAD, and byte Range requests through sendRawPreview', async () => {
    const dir = mkTempDir();
    const vid = path.join(dir, 'clip.mp4');
    fs.writeFileSync(vid, Buffer.from('0123456789abcdef'));

    const srv = http.createServer((req, res) => {
      try {
        const file = openLocalMedia(vid);
        sendRawPreview(req, res, file, '[test]');
      } catch (e) {
        res.writeHead(500);
        res.end(String(e));
      }
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}/api/local-media`;
    try {
      const full = await fetch(base);
      expect(full.status).toBe(200);
      expect(full.headers.get('content-type')).toBe('video/mp4');
      expect(full.headers.get('cache-control')).toBe('no-cache');
      expect(full.headers.get('cross-origin-resource-policy')).toBe('same-origin');
      const etag = full.headers.get('etag');
      expect(etag).toBeTruthy();
      expect(await full.text()).toBe('0123456789abcdef');

      const notMod = await fetch(base, { headers: { 'if-none-match': etag! } });
      expect(notMod.status).toBe(304);
      expect(notMod.headers.get('content-type')).toBeNull();
      expect(await notMod.text()).toBe('');

      const head = await fetch(base, { method: 'HEAD' });
      expect(head.status).toBe(200);
      expect(head.headers.get('content-length')).toBe('16');
      expect(await head.text()).toBe('');

      const partial = await fetch(base, { headers: { range: 'bytes=4-7' } });
      expect(partial.status).toBe(206);
      expect(partial.headers.get('content-range')).toBe('bytes 4-7/16');
      expect(await partial.text()).toBe('4567');
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it('blocks cross-site Sec-Fetch-Site and foreign Referer on /api/local-media and refuses directory deletion when onlyFile=true', async () => {
    const dir = mkTempDir();
    const stateDir = path.join(dir, 'state');
    const subDir = path.join(dir, 'assets');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(subDir, { recursive: true });
    const img = path.join(subDir, 'shot.png');
    fs.writeFileSync(img, Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 8, 7, 6]));

    // Atomic server-side directory guard for StreamView delete:
    expect(expectErr(() => deleteFsEntry(dir, { path: 'assets', onlyFile: true })).status).toBe(400);
    expect(fs.existsSync(img)).toBe(true);

    const port = await getFreePort();
    const store = createMemoryStore();
    const sessions = new SessionManager({ port, token: 'test-tok', stateDir });
    const usage = createUsage({
      stateDir,
      source: { sessions: () => sessions.list(), tasks: () => store.tasks(), projects: () => store.projects() },
    });
    const app = createApp({
      port,
      mobilePort: 0,
      token: 'test-tok',
      store,
      sessions,
      stateDir,
      usage,
    });
    await new Promise<void>((r) => app.server.listen(port, '127.0.0.1', r));
    const origin = `http://127.0.0.1:${port}`;
    const url = `${origin}/api/local-media?path=${encodeURIComponent(img)}`;
    try {
      const crossSite = await fetch(url, { headers: { 'sec-fetch-site': 'cross-site' } });
      expect(crossSite.status).toBe(403);

      const foreignRef = await fetch(url, { headers: { referer: 'https://evil.example/probe.html' } });
      expect(foreignRef.status).toBe(403);

      const sameOrigin = await fetch(url, {
        headers: { 'sec-fetch-site': 'same-origin', referer: `${origin}/` },
      });
      expect(sameOrigin.status).toBe(200);
      expect(sameOrigin.headers.get('cross-origin-resource-policy')).toBe('same-origin');
      expect((await sameOrigin.arrayBuffer()).byteLength).toBe(8);
    } finally {
      await new Promise<void>((r) => app.server.close(() => r()));
      app.wss.close();
      await app.mobile.close();
    }
  });
});
