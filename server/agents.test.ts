import { describe, it, expect } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agyConversationState, agyLogsDir, agyResumeId, agySessionLogFile, agyTranscriptFile, agyUsable, agyUserStatusLine, buildGenerator, buildLaunch, claudeResumeId, codexHasUserDeveloperInstructions, codexLaunch, codexPeerAuthPolicy, estimateWindowsCmdLineChars, evaluateCodexShellEnvPolicy, formatHookCommand, formatStatusLineCommand, FULL_ACCESS, NODE, NOTIFY, pruneAgyLogs, readCodexUserDeveloperInstructions, shortPath, userStatusLine, writeHookFiles } from './agents.ts';
import { agyPrimaryWorkspaces, prependEnvPath } from './sessions.ts';
import { pickColor } from './store.ts';
import { TASK_COLORS } from '../shared/protocol.ts';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-test-'));
const build = (agent: 'claude' | 'codex' | 'agy' | 'fake', prompt: string, sessionId = 'sid') =>
  buildLaunch({ agent, sessionId, prompt, stateDir });

// Windows runs codex.js on the bundled Node (one prefix arg); POSIX runs whatever `codex` resolves to, often no prefix.
const codexPrefix = codexLaunch().prefix.length;

describe('buildLaunch', () => {
  it('codex hook args are byte-identical to the M0 probe format and never bypass trust', () => {
    const { args } = build('codex', 'do it');
    const hookToml = (ev: string) => `hooks.${ev}=[{hooks=[{type="command",command='${NODE} "${NOTIFY}" codex ${ev}',timeout=5}]}]`;
    expect(args.slice(codexPrefix)).toEqual([
      '-c', hookToml('SessionStart'),
      '-c', hookToml('UserPromptSubmit'),
      '-c', hookToml('Stop'),
      '-c', hookToml('PermissionRequest'),
      '-c', 'check_for_update_on_startup=false',
      '--dangerously-bypass-approvals-and-sandbox',
      'do it',
    ]);
    expect(args.join(' ')).not.toContain('--dangerously-bypass-hook-trust');
  });

  it('instructions: claude appends a system prompt, codex merges user developer_instructions (degrading on unparseable TOML), agy uses immutable sha8 AGENTS.md folders', () => {
    const prevHome = process.env.CODEX_HOME;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-codex-home-'));
    process.env.CODEX_HOME = home;
    try {
      const withInstr = (agent: 'claude' | 'codex' | 'agy' | 'fake', text = 'be nice "quoted"') =>
        buildLaunch({ agent, sessionId: 's', prompt: 'do it', stateDir, instructions: text }).args;

      const c = withInstr('claude');
      const ci = c.indexOf('--append-system-prompt');
      expect(c[ci + 1]).toBe('be nice "quoted"');
      expect(ci).toBeLessThan(c.indexOf('do it'));
      expect(c.at(-1)).toBe('do it');

      const x = withInstr('codex');
      expect(x).toContain(`developer_instructions=${JSON.stringify('be nice "quoted"')}`);
      // The hook flags stay byte-identical: the instructions flag sits after them.
      const plain = build('codex', 'do it').args;
      expect(x.filter(a => a.startsWith('hooks.'))).toEqual(plain.filter(a => a.startsWith('hooks.')));
      expect(x[x.findIndex(a => a.startsWith('developer_instructions')) - 1]).toBe('-c');

      // agy uses an immutable content-hashed folder (<stateDir>/agy-instructions/<sha8>/AGENTS.md).
      const plainAgy = build('agy', 'do it').args;
      const a = withInstr('agy');
      const expectedHash = crypto.createHash('sha256').update('be nice "quoted"\n', 'utf8').digest('hex').slice(0, 8);
      const ruleDir = path.join(stateDir, 'agy-instructions', expectedHash);
      expect(a.filter((v, i) => a[i - 1] === '--add-dir')).toEqual([...plainAgy.filter((v, i) => plainAgy[i - 1] === '--add-dir'), ruleDir]);
      expect(fs.readFileSync(path.join(ruleDir, 'AGENTS.md'), 'utf8')).toBe('be nice "quoted"\n');
      expect(a.slice(-2)).toEqual(['-i', 'do it']);
      expect(plainAgy).not.toContain(ruleDir);
      expect(withInstr('fake')).toEqual(build('fake', 'do it').args);
      expect(plain.join(' ')).not.toContain('developer_instructions');
      expect(build('claude', 'do it').args).not.toContain('--append-system-prompt');

      // Codex merges user-defined developer_instructions instead of silently skipping
      expect(codexHasUserDeveloperInstructions()).toBe(false); // no config.toml
      expect(readCodexUserDeveloperInstructions()).toEqual({ status: 'none' });
      fs.writeFileSync(path.join(home, 'config.toml'), 'model = "x"\n  developer_instructions = "mine"\n');
      expect(codexHasUserDeveloperInstructions()).toBe(true);
      expect(readCodexUserDeveloperInstructions()).toEqual({ status: 'ok', value: 'mine', configKey: 'developer_instructions' });
      expect(withInstr('codex')).toContain(`developer_instructions=${JSON.stringify('mine\n\nbe nice "quoted"')}`);

      // Active profile developer_instructions writes back to the same profiles.<p>.developer_instructions key
      fs.writeFileSync(path.join(home, 'config.toml'), 'profile = "work"\n[profiles.work]\ndeveloper_instructions = "prof"\n');
      expect(readCodexUserDeveloperInstructions()).toEqual({ status: 'ok', value: 'prof', configKey: 'profiles.work.developer_instructions' });
      expect(withInstr('codex')).toContain(`profiles.work.developer_instructions=${JSON.stringify('prof\n\nbe nice "quoted"')}`);

      // Multi-line TOML developer_instructions also merges cleanly
      fs.writeFileSync(path.join(home, 'config.toml'), 'developer_instructions = """\nline1\nline2\n"""\n');
      expect(readCodexUserDeveloperInstructions()).toEqual({ status: 'ok', value: 'line1\nline2\n', configKey: 'developer_instructions' });
      expect(withInstr('codex')).toContain(`developer_instructions=${JSON.stringify('line1\nline2\n\nbe nice "quoted"')}`);

      // Malformed / unparseable TOML (including unmatched closing bracket after valid key) triggers circuit-breaker
      fs.writeFileSync(path.join(home, 'config.toml'), 'developer_instructions = "unterminated\n');
      expect(readCodexUserDeveloperInstructions().status).toBe('unparseable');
      expect(withInstr('codex').join(' ')).not.toContain('developer_instructions');

      fs.writeFileSync(path.join(home, 'config.toml'), 'developer_instructions = "mine"\nfoo = ]\n');
      expect(readCodexUserDeveloperInstructions().status).toBe('unparseable');
      expect(withInstr('codex').join(' ')).not.toContain('developer_instructions');

      fs.writeFileSync(path.join(home, 'config.toml'), 'developer_instructions = "mine"\ngarbage statement\n');
      expect(readCodexUserDeveloperInstructions().status).toBe('unparseable');
      expect(withInstr('codex').join(' ')).not.toContain('developer_instructions');

      // Commented out developer_instructions counts as none
      fs.writeFileSync(path.join(home, 'config.toml'), '# developer_instructions = "commented"\nmodel = "x"\n');
      expect(codexHasUserDeveloperInstructions()).toBe(false);
      expect(withInstr('codex')).toContain(`developer_instructions=${JSON.stringify('be nice "quoted"')}`);

      // Full Windows argv budget circuit-breaker: 8000-char inline prompt + 24KB instructions must NOT exceed 32767 chars
      const hugeLaunch = buildLaunch({
        agent: 'codex',
        sessionId: 's-huge',
        prompt: 'P'.repeat(8000),
        stateDir,
        instructions: 'M'.repeat(24_000),
      });
      expect(hugeLaunch.args.join(' ')).not.toContain('developer_instructions');
      expect(estimateWindowsCmdLineChars(hugeLaunch.file, hugeLaunch.args)).toBeLessThan(32_767);
    } finally {
      if (prevHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prevHome;
    }
  });

  it('concurrent agy launches on different projects isolate AGENTS.md by content hash and stay recognized by agyPrimaryWorkspaces', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-agy-hash-'));
    try {
      const a1 = buildLaunch({ agent: 'agy', sessionId: 's1', prompt: 'p1', stateDir: tmp, instructions: '# Project A rules' }).args;
      const a2 = buildLaunch({ agent: 'agy', sessionId: 's2', prompt: 'p2', stateDir: tmp, instructions: '# Project B rules' }).args;
      const a1Again = buildLaunch({ agent: 'agy', sessionId: 's3', prompt: 'p3', stateDir: tmp, instructions: '# Project A rules' }).args;

      const dir1 = a1[a1.lastIndexOf('--add-dir') + 1];
      const dir2 = a2[a2.lastIndexOf('--add-dir') + 1];
      const dir1Again = a1Again[a1Again.lastIndexOf('--add-dir') + 1];

      expect(dir1).not.toBe(dir2);
      expect(dir1).toBe(dir1Again); // identical content reuses same immutable directory
      expect(fs.readFileSync(path.join(dir1, 'AGENTS.md'), 'utf8')).toBe('# Project A rules\n');
      expect(fs.readFileSync(path.join(dir2, 'AGENTS.md'), 'utf8')).toBe('# Project B rules\n');

      // agyPrimaryWorkspaces recognizes strictly 8-hex hashed instruction folders, rejecting non-hex and foreign paths
      const hooks = path.join(tmp, 'agy-hooks');
      const collab = path.join(tmp, 'collab', 'proj-a');
      expect(agyPrimaryWorkspaces('/proj-a', tmp, [hooks, collab, dir1], collab)).toBe(true);
      expect(agyPrimaryWorkspaces('/proj-a', tmp, [hooks, collab, path.join(tmp, 'agy-instructions', 'evil')], collab)).toBe(false);
      expect(agyPrimaryWorkspaces('/proj-a', tmp, [hooks, collab, dir1, '/foreign-branch'], collab)).toBe(false);

      // Explicit instructionsDir (e.g., room roles) updates stale AGENTS.md even when content changes
      const roleDir = path.join(tmp, 'room-roles', 'reviewer');
      buildLaunch({ agent: 'agy', sessionId: 'r1', prompt: 'p', stateDir: tmp, instructions: 'v1 role', instructionsDir: roleDir });
      expect(fs.readFileSync(path.join(roleDir, 'AGENTS.md'), 'utf8')).toBe('v1 role\n');
      buildLaunch({ agent: 'agy', sessionId: 'r2', prompt: 'p', stateDir: tmp, instructions: 'v2 role updated', instructionsDir: roleDir });
      expect(fs.readFileSync(path.join(roleDir, 'AGENTS.md'), 'utf8')).toBe('v2 role updated\n');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('claude puts the prompt last and knows its native session id', () => {
    const l = build('claude', 'hello');
    expect(l.args.at(-1)).toBe('hello');
    expect(l.args[0]).toBe('--session-id');
    expect(l.args[1]).toBe(l.nativeSessionId);
    expect(build('claude', '').args.slice(-2)).toEqual([expect.stringMatching(/claude-hooks\.json$/), '--dangerously-skip-permissions']);
  });

  it('resume uses each CLI\'s M0-verified command, keeps the native id and the codex hook flags', () => {
    const resume = (agent: 'claude' | 'codex' | 'agy' | 'fake') => buildLaunch({ agent, sessionId: 's', prompt: 'ignored', stateDir, resume: 'n-1' });
    const c = resume('claude');
    expect(c.args.slice(0, 2)).toEqual(['--resume', 'n-1']);
    expect(c.nativeSessionId).toBe('n-1');
    const x = resume('codex');
    expect(x.args.slice(codexPrefix, codexPrefix + 2)).toEqual(['resume', 'n-1']);
    expect(x.args.slice(codexPrefix + 2)).toEqual(build('codex', '').args.slice(codexPrefix)); // trust hashes still match
    expect(resume('agy').args.slice(0, 2)).toEqual(['--conversation', 'n-1']);
    for (const a of ['claude', 'codex', 'agy', 'fake'] as const) {
      expect(resume(a).args).not.toContain('ignored');
      expect(resume(a).nativeSessionId).toBe('n-1');
    }
  });

  it('every real CLI starts with full permissions, new and resumed', () => {
    expect(FULL_ACCESS).toEqual({
      claude: '--dangerously-skip-permissions',
      codex: '--dangerously-bypass-approvals-and-sandbox',
      agy: '--dangerously-skip-permissions',
      pi: '--approve',
    });
    for (const a of ['claude', 'codex', 'agy', 'pi'] as const) {
      expect(buildLaunch({ agent: a, sessionId: 'sid', prompt: 'x', stateDir }).args).toContain(FULL_ACCESS[a]);
      expect(buildLaunch({ agent: a, sessionId: 'sid', prompt: '', stateDir }).args).toContain(FULL_ACCESS[a]);
      expect(buildLaunch({ agent: a, sessionId: 's', prompt: '', stateDir, resume: 'n-1' }).args).toContain(FULL_ACCESS[a]);
    }
    expect(build('fake', 'x').args.join(' ')).not.toContain('--dangerously');
  });

  it('agy uses -i for the prompt and passes --settings for statusLine', () => {
    const a = build('agy', 'hi');
    expect(a.args.slice(-2)).toEqual(['-i', 'hi']);
    expect(a.args.slice(0, 2)).toEqual(['--settings', expect.stringMatching(/agy-settings\.json$/)]);
    expect(build('agy', '').args).not.toContain('-i');
  });

  it('long prompts go to a file; leading dash gets a space', () => {
    const l = build('fake', 'x'.repeat(8001), 'long-1');
    const file = path.join(stateDir, 'prompts', 'long-1.md');
    expect(fs.readFileSync(file, 'utf8')).toHaveLength(8001);
    expect(l.args.at(-1)).toContain(file);
    expect(build('fake', '-rf').args.at(-1)).toBe(' -rf');
  });
});

describe('agy hook and settings files', () => {
  it('commands use PATH-resolved wrappers with no paths or quotes, and agy-settings.json stacks under the default status line', async () => {
    const { writeHookFiles } = await import('./agents.ts');
    const prev = process.env.AGY_CONFIG_DIR;
    process.env.AGY_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-agy-cfg-'));
    try {
      writeHookFiles(stateDir);
    } finally {
      if (prev === undefined) delete process.env.AGY_CONFIG_DIR; else process.env.AGY_CONFIG_DIR = prev;
    }
    expect(agyUsable()).toBe(true);
    const file = path.join(stateDir, 'agy-hooks', '.agents', 'hooks.json');
    expect(fs.existsSync(file)).toBe(true);
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    const cmds = Object.values(cfg.workbench).flatMap(v => (v as { command: string }[]).map(h => h.command));
    expect(cmds).toEqual([
      'shoal-hook agy SessionStart',
      'shoal-hook agy PreInvocation',
      'shoal-hook agy PostInvocation',
      'shoal-hook agy Stop',
    ]);
    for (const c of cmds) expect(c).not.toMatch(/["']/);
    const settings = JSON.parse(fs.readFileSync(path.join(stateDir, 'agy-settings.json'), 'utf8'));
    expect(settings.statusLine).toEqual({
      type: 'command',
      command: 'shoal-statusline agy',
      enabled: true,
      stack_with_default: true,
      padding: 0,
    });
    expect(settings.statusLine.command).not.toMatch(/["']/);
  });

  it('formatHookCommand and formatStatusLineCommand fall back to PATH wrappers when NODE or script path has spaces or shell/TOML metacharacters', () => {
    expect(formatHookCommand('codex', 'Stop', 'node', 'G:/repo/hooks/notify.mjs')).toBe('node "G:/repo/hooks/notify.mjs" codex Stop');
    expect(formatHookCommand('codex', 'Stop', 'D:/Program Files/Shoal/app/node.exe', 'D:/Program Files/Shoal/app/hooks/notify.mjs')).toBe('shoal-hook codex Stop');
    expect(formatHookCommand('codex', 'Stop', "C:/Users/O'Brien/Shoal/node.exe", 'G:/repo/hooks/notify.mjs')).toBe('shoal-hook codex Stop');
    expect(formatHookCommand('codex', 'Stop', 'D:/Apps(1)/Shoal/node.exe', 'G:/repo/hooks/notify.mjs')).toBe('shoal-hook codex Stop');
    expect(formatHookCommand('codex', 'Stop', 'node', "C:/Users/O'Brien/hooks/notify.mjs")).toBe('shoal-hook codex Stop');
    expect(formatHookCommand('codex', 'Stop', 'node', 'C:/Users/a$b/hooks/notify.mjs')).toBe('shoal-hook codex Stop');
    expect(formatStatusLineCommand('claude', 'node', 'G:/repo/hooks/statusline.mjs')).toBe('node "G:/repo/hooks/statusline.mjs" claude');
    expect(formatStatusLineCommand('claude', 'D:/Program Files/Shoal/app/node.exe', 'D:/Program Files/Shoal/app/hooks/statusline.mjs')).toBe('shoal-statusline claude');
    expect(formatStatusLineCommand('claude', 'node', 'C:/Users/a%20b/hooks/statusline.mjs')).toBe('shoal-statusline claude');
  });

  it.runIf(process.platform === 'win32')('shoal-hook.cmd and shoal-statusline.cmd relay stdin JSON over HTTP through cmd /c and PowerShell under spaced paths', async () => {
    const spaced = fs.mkdtempSync(path.join(os.tmpdir(), 'wb spaced state '));
    const spacedNodeDir = path.join(spaced, 'Program Files (x86)', 'Shoal');
    fs.mkdirSync(spacedNodeDir, { recursive: true });
    const spacedNode = path.join(spacedNodeDir, 'node.exe');
    fs.copyFileSync(process.execPath, spacedNode);
    const stDir = path.join(spaced, 'state dir');
    writeHookFiles(stDir);
    const binDir = path.join(stDir, 'bin');

    const received: Array<{ sessionId: string; agent: string; event: string; payload: unknown }> = [];
    const srv = http.createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        if (req.url === '/hook' && req.headers.authorization === 'Bearer test-tok') {
          received.push(JSON.parse(body));
          res.writeHead(200).end('ok');
        } else {
          res.writeHead(403).end('denied');
        }
      });
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as AddressInfo).port;

    const env = Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
    );
    prependEnvPath(env, binDir);
    env.WORKBENCH_NODE = spacedNode;
    env.WORKBENCH_SESSION_ID = 'sid-spaced-test';
    env.WORKBENCH_PORT = String(port);
    env.WORKBENCH_HOOK_TOKEN = 'test-tok';
    env.WORKBENCH_USER_STATUSLINE = 'echo user-sl-ok';

    const runCmd = (file: string, args: string[], stdinText: string) =>
      new Promise<string>((resolve, reject) => {
        const child = spawn(file, args, { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
        let out = '';
        let err = '';
        child.stdout.setEncoding('utf8').on('data', (c) => { out += c; });
        child.stderr.setEncoding('utf8').on('data', (c) => { err += c; });
        child.on('error', reject);
        child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`${file} exited ${code}: ${err}`))));
        child.stdin.end(stdinText);
      });

    try {
      const cmdOut = await runCmd('cmd.exe', ['/d', '/c', 'shoal-hook agy SessionStart'], JSON.stringify({ conversationId: 'conv-cmd' }));
      expect(cmdOut).toBe('{}');

      await runCmd('powershell.exe', ['-NoProfile', '-Command', 'shoal-hook codex Stop'], JSON.stringify({ turn: 2 }));

      const slOut = await runCmd(
        'cmd.exe',
        ['/d', '/c', 'shoal-statusline agy'],
        JSON.stringify({ quota: { flash: { remaining_fraction: 0.75, reset_time: '2026-11-26T00:00:00Z' } } }),
      );
      expect(slOut.trim()).toBe('user-sl-ok');

      expect(received).toHaveLength(3);
      expect(received[0]).toMatchObject({ sessionId: 'sid-spaced-test', agent: 'agy', event: 'SessionStart', payload: { conversationId: 'conv-cmd' } });
      expect(received[1]).toMatchObject({ sessionId: 'sid-spaced-test', agent: 'codex', event: 'Stop', payload: { turn: 2 } });
      expect(received[2]).toMatchObject({
        sessionId: 'sid-spaced-test',
        agent: 'agy',
        event: 'RateLimits',
        payload: { quota: { flash: { remaining_fraction: 0.75, reset_time: '2026-11-26T00:00:00Z' } } },
      });
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      fs.rmSync(spaced, { recursive: true, force: true });
      fs.rmSync(path.join(os.tmpdir(), 'shoal-statusline-sid-spaced-test.json'), { force: true });
    }
  });

  it('writeHookFiles writes bundled fallback node path in shims when WORKBENCH_BUNDLED=1 and includes cygpath guard', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-bundled-shim-'));
    const prev = process.env.WORKBENCH_BUNDLED;
    process.env.WORKBENCH_BUNDLED = '1';
    try {
      writeHookFiles(dir);
      const cmdShim = fs.readFileSync(path.join(dir, 'bin', 'shoal-hook.cmd'), 'utf8');
      expect(cmdShim).toContain(`"${process.execPath.replaceAll('%', '%%')}" "%~dp0notify.mjs" %*`);
      const shShim = fs.readFileSync(path.join(dir, 'bin', 'shoal-hook'), 'utf8');
      expect(shShim).toContain('cygpath -w');
      expect(shShim).toContain(`'${process.execPath.replaceAll("'", "'\\''")}' "$DIR/notify.mjs" "$@"`);
    } finally {
      if (prev === undefined) delete process.env.WORKBENCH_BUNDLED; else process.env.WORKBENCH_BUNDLED = prev;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === 'win32')('shortPath keeps lowercase .mjs so Node ESM loader accepts paths under spaced dirs', () => {
    const spaced = fs.mkdtempSync(path.join(os.tmpdir(), 'wb space dir '));
    const hooksDir = path.join(spaced, 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    const statusline = path.join(hooksDir, 'statusline.mjs');
    const spacedFile = path.join(hooksDir, 'my statusline.mjs');
    fs.writeFileSync(statusline, 'process.stdout.write("ok");\n');
    fs.writeFileSync(spacedFile, 'process.stdout.write("ok");\n');
    try {
      const s1 = shortPath(statusline);
      if (!s1.includes(' ')) {
        expect(path.basename(s1)).toBe('statusline.mjs');
        expect(execFileSync(process.execPath, [s1], { encoding: 'utf8' })).toBe('ok');
      }
      const s2 = shortPath(spacedFile);
      if (!s2.includes(' ')) {
        expect(path.extname(s2)).toBe('.mjs');
        expect(execFileSync(process.execPath, [s2], { encoding: 'utf8' })).toBe('ok');
      }
    } finally {
      fs.rmSync(spaced, { recursive: true, force: true });
    }
  });

  it('agyUserStatusLine reads ~/.gemini/antigravity-cli/settings.json and expands leading ~', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-agy-sl-'));
    const prev = process.env.AGY_CONFIG_DIR;
    process.env.AGY_CONFIG_DIR = dir;
    try {
      expect(agyUserStatusLine()).toEqual({ stackWithDefault: true, padding: 0 });
      fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ statusLine: { command: '~/my-sl.sh', stack_with_default: false, padding: 1 } }));
      expect(agyUserStatusLine()).toEqual({ command: `${os.homedir()}/my-sl.sh`, stackWithDefault: false, padding: 1 });
      fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ statusLine: { command: '~/my-sl.sh', enabled: false } }));
      expect(agyUserStatusLine()).toEqual({ stackWithDefault: true, padding: 0 });
    } finally {
      if (prev === undefined) delete process.env.AGY_CONFIG_DIR; else process.env.AGY_CONFIG_DIR = prev;
    }
  });
});

describe('read-only guard of delegated reviewers', () => {
  const launch = (agent: 'claude' | 'codex' | 'agy' | 'pi', o: { readOnlyGuard?: boolean; resume?: string } = {}) =>
    buildLaunch({ agent, sessionId: 's', prompt: 'review', stateDir, readOnly: true, permissionMode: 'full', ...o }).args;
  const addDirs = (args: string[]) => args.flatMap((v, i) => (v === '--add-dir' ? [args[i + 1]] : []));

  it('writes the guard hook for claude and agy without touching the files ordinary sessions load', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-guard-'));
    try {
      writeHookFiles(dir);
      const read = (...p: string[]) => JSON.parse(fs.readFileSync(path.join(dir, ...p), 'utf8'));
      const normal = read('claude-hooks.json');
      const guarded = read('claude-readonly-hooks.json');
      expect(normal.hooks.PreToolUse).toBeUndefined();
      const { PreToolUse, ...others } = guarded.hooks;
      expect(others).toEqual(normal.hooks);
      expect(PreToolUse[0].matcher).toBe('*');
      expect(PreToolUse[0].hooks[0].command).toMatch(/readonly-guard(\.mjs")? claude$/);

      expect(JSON.stringify(read('agy-hooks', '.agents', 'hooks.json'))).not.toContain('PreToolUse');
      expect(read('agy-readonly', '.agents', 'hooks.json')['workbench-readonly'].PreToolUse[0])
        .toMatchObject({ matcher: '*', hooks: [{ command: 'shoal-readonly-guard agy' }] });
      expect(read('agy-settings.json').permissions).toBeUndefined();
      expect(read('agy-readonly-settings.json').permissions.deny).toEqual(['write_file(*)']);
      for (const f of ['readonly-guard.mjs', 'readonly-policy.mjs', 'shoal-readonly-guard', 'shoal-readonly-guard.cmd']) {
        expect(fs.existsSync(path.join(dir, 'bin', f)), f).toBe(true);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never passes a skip-permissions flag, on a new session or a resumed one', () => {
    for (const resume of [undefined, '0199d7a4-0000-7000-8000-000000000001']) {
      for (const agent of ['claude', 'codex', 'agy', 'pi'] as const) {
        const args = launch(agent, { readOnlyGuard: true, resume });
        expect(args.filter(a => /dangerously|bypass/i.test(a)), agent).toEqual([]);
      }
      const claude = launch('claude', { readOnlyGuard: true, resume });
      expect(claude.join(' ')).toContain('claude-readonly-hooks.json');
      expect(claude[claude.indexOf('--permission-mode') + 1]).toBe('dontAsk');
      // The flag takes every word up to the next flag, so the prompt must not follow it directly.
      const denied = claude.slice(claude.indexOf('--disallowedTools') + 1);
      expect(denied.slice(0, denied.findIndex(a => a.startsWith('--')))).toEqual(['Edit', 'Write', 'NotebookEdit', 'ExitPlanMode']);
      if (!resume) expect(claude.at(-1)).toBe('review');
      const codex = launch('codex', { readOnlyGuard: true, resume });
      expect(codex[codex.indexOf('-s') + 1]).toBe('read-only');
      expect(codex[codex.indexOf('-a') + 1]).toBe('never');
      const agy = launch('agy', { readOnlyGuard: true, resume });
      expect(agy.join(' ')).toContain('agy-readonly-settings.json');
      expect(addDirs(agy)).toContain(path.join(stateDir, 'agy-readonly'));
      const pi = launch('pi', { readOnlyGuard: true, resume });
      expect(pi[pi.indexOf('--tools') + 1]).toBe('read,grep,find,ls');
    }
  });

  it('refuses a CLI that has no read-only mode', () => {
    const custom = { agent: 'mycli', sessionId: 's', prompt: 'review', stateDir, readOnly: true };
    expect(() => buildLaunch({ ...custom, readOnlyGuard: true })).toThrow('没有只读模式');
    expect(() => buildLaunch(custom)).not.toThrow();
  });

  it('rooms pass readOnly alone and keep their launch arguments', () => {
    expect(launch('claude').join(' ')).toContain('claude-hooks.json');
    expect(launch('claude').join(' ')).not.toContain('dontAsk');
    expect(launch('agy').join(' ')).toContain('agy-settings.json');
    expect(addDirs(launch('agy'))).not.toContain(path.join(stateDir, 'agy-readonly'));
  });

  it('never puts a claude flag that takes several words right before the prompt', () => {
    const roomDir = path.join(stateDir, 'rooms', 'r1');
    for (const readOnly of [true, false]) {
      for (const permissionMode of ['normal', 'full'] as const) {
        const { args } = buildLaunch({ agent: 'claude', sessionId: 's', prompt: 'review', stateDir, readOnly, permissionMode, extraDirs: [roomDir] });
        const lastFlag = args.findLastIndex(a => a.startsWith('--'));
        expect(['--add-dir', '--disallowedTools']).not.toContain(args[lastFlag]);
        expect(args.at(-1)).toBe('review');
        expect(addDirs(args)).toEqual([roomDir]);
      }
    }
  });
});

describe('pickColor', () => {
  it('picks the least used color, ties to the first', () => {
    expect(pickColor([])).toBe(TASK_COLORS[0]);
    expect(pickColor([{ color: TASK_COLORS[0] }])).toBe(TASK_COLORS[1]);
    const all = TASK_COLORS.map(color => ({ color }));
    expect(pickColor([...all, { color: TASK_COLORS[0] }, { color: TASK_COLORS[1] }])).toBe(TASK_COLORS[2]);
    expect(pickColor([...all.slice(0, 8)])).toBe(TASK_COLORS[8]);
  });
});

describe('buildGenerator', () => {
  const gen = (agent: 'claude' | 'codex' | 'agy' | 'fake', prompt = 'PROMPT') => buildGenerator(agent, prompt, 'OUT.md');

  it('claude: headless haiku without tools or session, prompt on stdin, no --bare', () => {
    const g = gen('claude')!;
    expect(g.args).toEqual(['-p', '--model', 'haiku', '--tools', '', '--no-session-persistence']);
    expect(g.args).not.toContain('--bare');
    expect(g.stdin).toBe('PROMPT');
    expect(g.outFile).toBeNull();
  });

  it('codex: ephemeral read-only exec, no -m, result in the output file, prompt on stdin', () => {
    const g = gen('codex')!;
    expect(g.args).not.toContain('-m');
    expect(g.args.slice(-3)).toEqual(['-o', 'OUT.md', '-']);
    expect(g.args).toContain('--ephemeral');
    expect(g.stdin).toBe('PROMPT');
    expect(g.outFile).toBe('OUT.md');
  });

  it('agy: headless -p is disabled (returns null) to protect account policy and avoid sidecar sprawl', () => {
    expect(gen('agy')).toBeNull();
    expect(gen('agy', '-x')).toBeNull();
  });

  it('fake: runs the fake generator script with the prompt on stdin', () => {
    const g = gen('fake')!;
    expect(g.args[0]).toMatch(/fake-handoff\.mjs$/);
    expect(g.stdin).toBe('PROMPT');
  });

  it.runIf(process.platform === 'win32')('unwraps custom-prefix codex.cmd / claude.cmd and returns null for non-unwrappable batch scripts', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-gen-win-'));
    const emptyAppData = path.join(root, 'empty-appdata');
    const customDir = path.join(root, 'Program Files', 'nodejs');
    const codexJs = path.join(customDir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    const claudeExe = path.join(customDir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
    fs.mkdirSync(emptyAppData, { recursive: true });
    fs.mkdirSync(path.dirname(codexJs), { recursive: true });
    fs.mkdirSync(path.dirname(claudeExe), { recursive: true });
    fs.writeFileSync(codexJs, '');
    fs.writeFileSync(claudeExe, 'MZ');
    fs.writeFileSync(path.join(customDir, 'codex.cmd'), '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n');
    fs.writeFileSync(path.join(customDir, 'claude.cmd'), '@ECHO off\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\r\n');

    const prevAppData = process.env.APPDATA;
    const prevPathKeys = Object.keys(process.env).filter((k) => k.toLowerCase() === 'path');
    const savedPaths = prevPathKeys.map((k) => [k, process.env[k]] as const);
    try {
      process.env.APPDATA = emptyAppData;
      for (const k of prevPathKeys) delete process.env[k];
      process.env.Path = customDir;

      const gx = buildGenerator('codex', 'P', 'OUT.md')!;
      expect(gx.file).toBe(process.execPath);
      expect(gx.args[0]).toBe(codexJs);

      const gc = buildGenerator('claude', 'P', 'OUT.md')!;
      expect(gc.file).toBe(claudeExe);
      expect(gc.args[0]).toBe('-p');

      // Non-unwrappable batch script with fixed args returns null instead of spawning raw .cmd.
      fs.writeFileSync(path.join(customDir, 'codex.cmd'), '@echo off\r\ncall custom-wrapper --flag %*\r\n');
      fs.writeFileSync(path.join(customDir, 'claude.cmd'), '@echo off\r\ncall custom-wrapper --flag %*\r\n');
      expect(buildGenerator('codex', 'P', 'OUT.md')).toBeNull();
      expect(buildGenerator('claude', 'P', 'OUT.md')).toBeNull();
    } finally {
      if (prevAppData === undefined) delete process.env.APPDATA; else process.env.APPDATA = prevAppData;
      delete process.env.Path;
      for (const [k, v] of savedPaths) {
        if (v !== undefined) process.env[k] = v;
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('claudeResumeId', () => {
  const OLD = '11111111-1111-4111-8111-111111111111';
  const LIVE = '22222222-2222-4222-8222-222222222222';
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-claude-cfg-'));
  const slug = path.join(cfg, 'projects', 'G--proj');
  fs.mkdirSync(slug, { recursive: true });
  const livePath = path.join(slug, `${LIVE}.jsonl`);
  fs.writeFileSync(livePath, '{}\n');

  const withConfig = <T>(fn: () => T): T => {
    const prev = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = cfg;
    try {
      return fn();
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prev;
    }
  };

  it('keeps the recorded id when its conversation exists', () => {
    expect(withConfig(() => claudeResumeId(LIVE, undefined))).toBe(LIVE);
  });

  it('falls back to the transcript uuid when the recorded id has no conversation', () => {
    expect(withConfig(() => claudeResumeId(OLD, livePath))).toBe(LIVE);
    expect(withConfig(() => claudeResumeId(null, livePath))).toBe(LIVE);
  });

  it('accepts a \\\\?\\ prefixed transcript path', () => {
    expect(withConfig(() => claudeResumeId(OLD, `\\\\?\\${livePath}`))).toBe(LIVE);
  });

  it('is undefined when neither exists, or the transcript name is not a uuid', () => {
    expect(withConfig(() => claudeResumeId(OLD, undefined))).toBeUndefined();
    expect(withConfig(() => claudeResumeId(OLD, path.join(slug, `${OLD}.jsonl`)))).toBeUndefined();
    const odd = path.join(slug, 'notes.jsonl');
    fs.writeFileSync(odd, '');
    expect(withConfig(() => claudeResumeId(OLD, odd))).toBeUndefined();
  });
});

describe('agyConversationState and agyResumeId', () => {
  const MAIN = 'ae1cac0a-c6a3-47d3-968f-06ba2f139408';
  const REV3 = '27e3af25-4cf9-449a-abb1-a1a9067c3ee7';
  const BOARD = '4f248e7c-98c1-4d50-94c3-036f8054f7c3';
  const COORD = 'c3672606-125b-4c58-a696-9fa210e37ab0';
  const WORKER = 'e41d8e7e-ff77-42b6-9a3e-19e4e651aadb';
  const ADOPTED = '99999999-9999-4999-8999-999999999999';
  const NESTED = '8d41fe36-576f-43a3-ba8f-23781cf46302';
  const MISSING = 'deadbeef-dead-4eef-8eef-deadbeefdead';

  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-agy-resume-'));
  const writeBrain = (id: string, entries: unknown[], fileName = 'transcript.jsonl') => {
    const f = path.join(cfg, 'brain', id, '.system_generated', 'logs', fileName);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, entries.map(e => JSON.stringify(e)).join('\n') + '\n');
    return f;
  };

  // Main conversation even with a >20 KB initial prompt (exceeds one 16 KB read chunk).
  const mainTp = writeBrain(MAIN, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: `<USER_REQUEST>${'x'.repeat(22_000)}</USER_REQUEST>` },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'done' },
  ]);
  // Read-only subagent (`reviewer-3`) spawned by MAIN via invoke_subagent: 0 user turns.
  const rev3Tp = writeBrain(REV3, [
    {
      step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE',
      content: `<SYSTEM_MESSAGE>\n[Message] sender=${MAIN} priority=MESSAGE_PRIORITY_HIGH content=Audit Angle 3\n</SYSTEM_MESSAGE>`,
    },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'VERDICT: REVISE' },
  ]);
  // Swarm worker whose step 0 is a missing/board sender and step 1 carries the coordinator assignment.
  writeBrain(COORD, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>run swarm</USER_REQUEST>' },
  ], 'transcript_full.jsonl');
  const workerTp = writeBrain(WORKER, [
    { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: `[Message] sender=${BOARD} content=[swarm] new board message #7` },
    { step_index: 1, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: `[Message] sender=${COORD} content=You have just started.` },
    { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'working' },
  ]);
  // Worker where the user already explicitly sent turns after resuming into it.
  const adoptedTp = writeBrain(ADOPTED, [
    { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: `[Message] sender=${COORD} content=assignment` },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'initial' },
    { step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>直接在这里处理吧</USER_REQUEST>' },
  ]);
  // One-shot `agy -p` headless review conversation spawned mid-turn.
  writeBrain(NESTED, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>Do not use any tools.</USER_REQUEST>' },
  ]);

  const withAgy = <T>(fn: () => T): T => {
    const prev = process.env.AGY_CONFIG_DIR;
    process.env.AGY_CONFIG_DIR = cfg;
    try {
      return fn();
    } finally {
      if (prev === undefined) delete process.env.AGY_CONFIG_DIR;
      else process.env.AGY_CONFIG_DIR = prev;
    }
  };

  it('distinguishes main conversations, background subagents, adopted workers and missing ids', () => {
    withAgy(() => {
      expect(agyConversationState(MAIN)).toEqual({ kind: 'main' });
      expect(agyConversationState(COORD)).toEqual({ kind: 'main' });
      expect(agyConversationState(REV3)).toEqual({ kind: 'subagent', parentIds: [MAIN], hasUserTurn: false });
      expect(agyConversationState(WORKER)).toEqual({ kind: 'subagent', parentIds: [BOARD, COORD], hasUserTurn: false });
      expect(agyConversationState(ADOPTED)).toEqual({ kind: 'subagent', parentIds: [COORD], hasUserTurn: true });
      expect(agyConversationState(MISSING)).toEqual({ kind: 'missing' });
      expect(agyConversationState('not-a-uuid')).toEqual({ kind: 'missing' });
    });
  });

  it('self-heals a subagent-poisoned nativeSessionId/transcriptPath back to the main coordinator', () => {
    withAgy(() => {
      expect(agyResumeId(REV3, rev3Tp)).toBe(MAIN);
      expect(agyResumeId(REV3, undefined)).toBe(MAIN);
      expect(agyResumeId(WORKER, `\\\\?\\${workerTp}`)).toBe(COORD);
      expect(agyTranscriptFile(agyResumeId(REV3, rev3Tp)!)).toBe(mainTp);
    });
  });

  it('recovers the primary TUI conversation when nativeSessionId was overwritten by a nested agy -p', () => {
    withAgy(() => {
      expect(agyResumeId(NESTED, mainTp)).toBe(MAIN);
    });
  });

  it('preserves a worker conversation where the user already explicitly sent turns', () => {
    withAgy(() => {
      expect(agyResumeId(ADOPTED, adoptedTp)).toBe(ADOPTED);
    });
  });

  it('returns undefined when neither native nor transcriptPath resolves on disk', () => {
    withAgy(() => {
      expect(agyResumeId(MISSING, undefined)).toBeUndefined();
      expect(agyResumeId(MISSING, path.join(cfg, 'brain', MISSING, '.system_generated', 'logs', 'transcript_full.jsonl'))).toBeUndefined();
    });
  });
});

describe('claude status line', () => {
  it('claude-hooks.json carries a statusLine command running hooks/statusline.mjs next to the hooks', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-test-'));
    writeHookFiles(dir);
    const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'claude-hooks.json'), 'utf8'));
    expect(cfg.statusLine).toEqual({ type: 'command', command: expect.stringMatching(/statusline\.mjs" claude$/) });
    expect(Object.keys(cfg.hooks)).toContain('Stop');
    expect(cfg.hooks.PostToolUse).toEqual([
      {
        matcher: 'AskUserQuestion|ExitPlanMode',
        hooks: [{ type: 'command', command: expect.stringMatching(/PostToolUse$/), timeout: 5 }],
      },
    ]);
    expect(cfg.hooks.PostToolUseFailure).toEqual([
      {
        matcher: 'AskUserQuestion|ExitPlanMode',
        hooks: [{ type: 'command', command: expect.stringMatching(/PostToolUseFailure$/), timeout: 5 }],
      },
    ]);
  });

  it('userStatusLine picks local, then project, then user settings, and ignores non-command lines', () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-sl-'));
    const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-sl-cfg-'));
    const old = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = cfgDir;
    try {
      expect(userStatusLine(cwd)).toBeUndefined();
      const write = (f: string, v: unknown) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof v === 'string' ? v : JSON.stringify(v)); };
      write(path.join(cfgDir, 'settings.json'), { statusLine: { type: 'command', command: 'user-sl' } });
      expect(userStatusLine(cwd)).toBe('user-sl');
      write(path.join(cwd, '.claude', 'settings.json'), { statusLine: { type: 'command', command: 'project-sl' } });
      expect(userStatusLine(cwd)).toBe('project-sl');
      write(path.join(cwd, '.claude', 'settings.local.json'), '{broken');
      expect(userStatusLine(cwd)).toBe('project-sl');
      write(path.join(cwd, '.claude', 'settings.local.json'), { statusLine: { type: 'static', command: 'x' } });
      expect(userStatusLine(cwd)).toBe('project-sl');
      write(path.join(cwd, '.claude', 'settings.local.json'), { statusLine: { type: 'command', command: 'local-sl' } });
      expect(userStatusLine(cwd)).toBe('local-sl');
    } finally {
      if (old === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = old;
    }
  });
});

describe('shoal collab hooks and agy collabDir', () => {
  it('writeHookFiles writes shoal-cli/notify/statusline scripts and shims, collab/, and removes the agy skill older versions synced', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-shoal-'));
    const dir = path.join(root, 'state');
    const staleSkill = path.join(dir, 'agy-hooks', '.agents', 'skills', 'shoal-collab', 'SKILL.md');
    fs.mkdirSync(path.dirname(staleSkill), { recursive: true });
    fs.writeFileSync(staleSkill, 'old');
    writeHookFiles(dir);
    for (const f of ['shoal-cli.mjs', 'notify.mjs', 'statusline.mjs', 'shoal.cmd', 'shoal-hook.cmd', 'shoal-statusline.cmd']) {
      expect(fs.existsSync(path.join(dir, 'bin', f))).toBe(true);
    }
    expect(fs.existsSync(path.join(dir, 'collab'))).toBe(true);
    for (const [shim, target] of [['shoal', 'shoal-cli.mjs'], ['shoal-hook', 'notify.mjs'], ['shoal-statusline', 'statusline.mjs']]) {
      const sh = fs.readFileSync(path.join(dir, 'bin', shim), 'utf8');
      expect(sh).not.toContain('\r\n');
      expect(sh).toContain(target);
    }
    expect(fs.existsSync(staleSkill)).toBe(false);
  });

  it('buildLaunch passes raw --add-dir <collabDir> for agy even when path contains spaces', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-agy-collab-'));
    const dir = path.join(root, 'state');
    const collabDir = path.join(root, 'collab dir with spaces');
    const launch = buildLaunch({ agent: 'agy', sessionId: 'sid-collab', prompt: 'hi', stateDir: dir, collabDir });
    const addDirs = launch.args.flatMap((v, i) => (v === '--add-dir' ? [launch.args[i + 1]] : []));
    expect(addDirs).toContain(collabDir);
  });
});

describe('codex shell_environment_policy compatibility', () => {
  it('evaluateCodexShellEnvPolicy enables peer auth file on-demand only when env inheritance would drop PORT/TOKEN', () => {
    // Default inherit="all" needs NO peer-auth file at all (env already carries PORT + TOKEN).
    expect(evaluateCodexShellEnvPolicy([])).toEqual({ allowSet: true, needsAuthFile: false, reason: 'env-inherited' });
    expect(evaluateCodexShellEnvPolicy(['[shell_environment_policy]\ninherit = "all"\nexclude = ["AWS_*"]\n'])).toEqual({
      allowSet: true, needsAuthFile: false, reason: 'env-inherited',
    });
    // Policies that drop WORKBENCH_PORT or WORKBENCH_PEER_TOKEN activate on-demand peer-auth file.
    expect(evaluateCodexShellEnvPolicy(['[shell_environment_policy]\ninherit = "core"\n\n[shell_environment_policy.set]\nFOO = "bar"\n'])).toEqual({
      allowSet: true, needsAuthFile: true,
    });
    expect(evaluateCodexShellEnvPolicy(['[shell_environment_policy]\ninherit = "all"\nignore_default_excludes = false\n'])).toEqual({
      allowSet: true, needsAuthFile: true,
    });
    expect(evaluateCodexShellEnvPolicy(['[shell_environment_policy]\ninherit = "core"\ninclude_only = ["PATH", "WORKBENCH_PEER_AUTH_FILE"]\n'])).toEqual({
      allowSet: true, needsAuthFile: true,
    });
    expect(evaluateCodexShellEnvPolicy(['[shell_environment_policy]\ninherit = "core"\ninclude_only = ["PATH", "WORKBENCH_*"]\n'])).toEqual({
      allowSet: true, needsAuthFile: true,
    });
    expect(evaluateCodexShellEnvPolicy(['[shell_environment_policy]\ninherit = "all"\nexclude = ["AWS_*", "*TOKEN*", "*SECRET*"]\n'])).toEqual({
      allowSet: true, needsAuthFile: true,
    });
    expect(evaluateCodexShellEnvPolicy(['[shell_environment_policy]\ninherit = "core"\n[shell_environment_policy.filters]\n"AWS_*" = "exclude"\n'])).toEqual({
      allowSet: true, needsAuthFile: true,
    });
    expect(evaluateCodexShellEnvPolicy(['[shell_environment_policy.filters]\n"PATH" = "include"\n"WORKBENCH_PEER_AUTH_FILE" = "include"\n'])).toEqual({
      allowSet: true, needsAuthFile: true,
    });
    // Commented-out strict rules and fake headers inside multi-line strings do not corrupt parsing.
    expect(evaluateCodexShellEnvPolicy([
      'description = """\n[shell_environment_policy]\ninherit = "none"\n"""\n[shell_environment_policy]\n# inherit = "none"\n# exclude = ["WORKBENCH_*"]\ninherit = "core"\n',
    ])).toEqual({ allowSet: true, needsAuthFile: true });
  });

  it('evaluateCodexShellEnvPolicy respects explicit strict isolation policies, inline tables, profiles, and fails closed on malformed TOML', () => {
    expect(evaluateCodexShellEnvPolicy(['[shell_environment_policy]\ninherit = "none"\n'])).toEqual({ allowSet: false, needsAuthFile: false, reason: 'inherit=none' });
    expect(evaluateCodexShellEnvPolicy(['shell_environment_policy.inherit = "none"\n'])).toEqual({ allowSet: false, needsAuthFile: false, reason: 'inherit=none' });
    // Whole-section inline tables (root, profile table, whole-profile inline, unicode escapes, multiline line-ending backslash)
    expect(evaluateCodexShellEnvPolicy(['shell_environment_policy = { inherit = "none" }\n'])).toEqual({ allowSet: false, needsAuthFile: false, reason: 'inherit=none' });
    expect(evaluateCodexShellEnvPolicy(['shell_environment_policy = { inherit = "core", exclude = ["WORKBENCH_*"] }\n'])).toEqual({ allowSet: false, needsAuthFile: false, reason: 'exclude' });
    expect(evaluateCodexShellEnvPolicy(['shell_environment_policy = { set = { WORKBENCH_PEER_AUTH_FILE = "" } }\n'])).toEqual({ allowSet: false, needsAuthFile: false, reason: 'explicit-set' });
    expect(evaluateCodexShellEnvPolicy(['[shell_environment_policy.set]\n"\\u0057ORKBENCH_PEER_AUTH_FILE" = ""\n'])).toEqual({ allowSet: false, needsAuthFile: false, reason: 'explicit-set' });
    expect(evaluateCodexShellEnvPolicy(['[shell_environment_policy.set]\n"\\U00000057ORKBENCH_PEER_AUTH_FILE" = ""\n'])).toEqual({ allowSet: false, needsAuthFile: false, reason: 'explicit-set' });
    expect(evaluateCodexShellEnvPolicy(['[shell_environment_policy]\nexclude = ["""WORKBENCH_\\\n  *"""]\n'])).toEqual({ allowSet: false, needsAuthFile: false, reason: 'exclude' });
    expect(evaluateCodexShellEnvPolicy([
      'profile = "strict"\n[profiles.strict]\nshell_environment_policy = { exclude = ["WORKBENCH_*"] }\n',
    ])).toEqual({ allowSet: false, needsAuthFile: false, reason: 'exclude' });
    expect(evaluateCodexShellEnvPolicy([
      'profile = "locked"\n[profiles]\nlocked = { shell_environment_policy = { inherit = "none" } }\n',
    ])).toEqual({ allowSet: false, needsAuthFile: false, reason: 'inherit=none' });
    // Malformed TOML fails closed
    expect(evaluateCodexShellEnvPolicy(['[shell_environment_policy]\nexclude = ["WORKBENCH_*"\n'])).toEqual({ allowSet: false, needsAuthFile: false, reason: 'parse-error' });
    expect(evaluateCodexShellEnvPolicy(['shell_environment_policy = { inherit = "none"\n'])).toEqual({ allowSet: false, needsAuthFile: false, reason: 'parse-error' });
    // Strict include_only / filters / exclude / set
    expect(evaluateCodexShellEnvPolicy(['[shell_environment_policy]\ninherit = "core"\ninclude_only = ["PATH", "HOME", "SystemRoot"]\n'])).toEqual({ allowSet: false, needsAuthFile: false, reason: 'include_only' });
    expect(evaluateCodexShellEnvPolicy(['[shell_environment_policy.filters]\n"PATH" = "include"\n"HOME" = "include"\n'])).toEqual({ allowSet: false, needsAuthFile: false, reason: 'filters-include-only' });
    expect(evaluateCodexShellEnvPolicy(['[shell_environment_policy]\ninherit = "core"\nexclude = [\n  "AWS_*",\n  "WORKBENCH_*",\n]\n'])).toEqual({ allowSet: false, needsAuthFile: false, reason: 'exclude' });
    expect(evaluateCodexShellEnvPolicy(['[shell_environment_policy]\nexclude = ["WORKBENCH_PEER_AUTH_FILE"]\n'])).toEqual({ allowSet: false, needsAuthFile: false, reason: 'exclude' });
    expect(evaluateCodexShellEnvPolicy(['[shell_environment_policy]\nexclude = ["WORKBENCH_PORT"]\n'])).toEqual({ allowSet: false, needsAuthFile: false, reason: 'exclude' });
    expect(evaluateCodexShellEnvPolicy(['[shell_environment_policy]\nexclude = ["WORKBENCH_PEER_TOKEN"]\n'])).toEqual({ allowSet: false, needsAuthFile: false, reason: 'exclude' });
    expect(evaluateCodexShellEnvPolicy(['[shell_environment_policy]\nexclude = ["*"]\n'])).toEqual({ allowSet: false, needsAuthFile: false, reason: 'exclude' });
    expect(evaluateCodexShellEnvPolicy(['[shell_environment_policy.filters]\n"WORKBENCH_*" = "exclude"\n'])).toEqual({ allowSet: false, needsAuthFile: false, reason: 'filters-exclude' });
    expect(evaluateCodexShellEnvPolicy(['[shell_environment_policy]\nfilters = { "*" = "exclude" }\n'])).toEqual({ allowSet: false, needsAuthFile: false, reason: 'filters-exclude' });
    expect(evaluateCodexShellEnvPolicy(['[shell_environment_policy]\nfilters = { "*" = "exclude", "WORKBENCH_PEER_AUTH_FILE" = "include" }\n'])).toEqual({ allowSet: true, needsAuthFile: true });
    expect(evaluateCodexShellEnvPolicy(['[shell_environment_policy.filters]\n"WORKBENCH_PEER_AUTH_FILE" = "exclude"\n"WORKBENCH_*" = "include"\n'])).toEqual({ allowSet: false, needsAuthFile: false, reason: 'filters-exclude' });
    expect(evaluateCodexShellEnvPolicy(['[shell_environment_policy.set]\nWORKBENCH_PEER_AUTH_FILE = ""\n'])).toEqual({ allowSet: false, needsAuthFile: false, reason: 'explicit-set' });
    expect(evaluateCodexShellEnvPolicy(['shell_environment_policy.set.WORKBENCH_PEER_AUTH_FILE = ""\n'])).toEqual({ allowSet: false, needsAuthFile: false, reason: 'explicit-set' });
    // Active profile layering
    expect(evaluateCodexShellEnvPolicy([
      'profile = "locked"\n[shell_environment_policy]\ninherit = "core"\n[profiles.locked.shell_environment_policy]\ninherit = "none"\n',
    ])).toEqual({ allowSet: false, needsAuthFile: false, reason: 'inherit=none' });
    // Trusted project layer overriding user layer
    expect(evaluateCodexShellEnvPolicy([
      '[shell_environment_policy]\ninherit = "none"\n',
      '[shell_environment_policy]\ninherit = "core"\n',
    ])).toEqual({ allowSet: true, needsAuthFile: true });
    expect(evaluateCodexShellEnvPolicy([
      '[shell_environment_policy]\ninherit = "core"\n',
      '[shell_environment_policy]\nexclude = ["WORKBENCH_*"]\n',
    ])).toEqual({ allowSet: false, needsAuthFile: false, reason: 'exclude' });
  });

  it('codexPeerAuthPolicy loads project .codex/config.toml ONLY for trusted projects (untrusted repos cannot weaken user policy)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-codex-policy-'));
    const codexHome = path.join(root, 'codex-home');
    const repo = path.join(root, 'repo');
    const sub = path.join(repo, 'packages', 'app');
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.codex'), { recursive: true });
    fs.mkdirSync(sub, { recursive: true });
    const prevHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = codexHome;
    try {
      // User sets inherit="none" and trusts parent workspace dir `root`, NOT nested git repo `repo`:
      // trusting parent workspace MUST NOT implicitly trust an independent nested git repo!
      fs.writeFileSync(
        path.join(codexHome, 'config.toml'),
        `[shell_environment_policy]\ninherit = "none"\n\n[projects.${JSON.stringify(root)}]\ntrust_level = "trusted"\n`,
        'utf8',
      );
      fs.writeFileSync(path.join(repo, '.codex', 'config.toml'), '[shell_environment_policy]\ninherit = "core"\n', 'utf8');
      expect(codexPeerAuthPolicy(sub)).toEqual({ allowSet: false, needsAuthFile: false, reason: 'inherit=none' });

      // Once user explicitly marks repo as trusted in $CODEX_HOME/config.toml, project config layers apply.
      fs.writeFileSync(
        path.join(codexHome, 'config.toml'),
        `[shell_environment_policy]\ninherit = "none"\n\n[projects.${JSON.stringify(repo)}]\ntrust_level = "trusted"\n`,
        'utf8',
      );
      expect(codexPeerAuthPolicy(sub)).toEqual({ allowSet: true, needsAuthFile: true });

      // Trusted project tightening to exclude WORKBENCH_* is also respected.
      fs.writeFileSync(path.join(repo, '.codex', 'config.toml'), '[shell_environment_policy]\ninherit = "core"\nexclude = ["WORKBENCH_*"]\n', 'utf8');
      expect(codexPeerAuthPolicy(sub)).toEqual({ allowSet: false, needsAuthFile: false, reason: 'exclude' });
    } finally {
      if (prevHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prevHome;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('buildLaunch injects non-secret WORKBENCH_PEER_AUTH_FILE via dotted set only for codex (new and resume), leaving hooks and other CLIs intact', () => {
    const authFile = path.join(stateDir, 'peer-auth', 'peer-test-sid.json');
    const fresh = buildLaunch({ agent: 'codex', sessionId: 'sid', prompt: 'hello', stateDir, peerAuthFile: authFile });
    const resumed = buildLaunch({ agent: 'codex', sessionId: 'sid', prompt: 'ignored', stateDir, resume: 'n-1', peerAuthFile: authFile });
    const expectedFlag = `shell_environment_policy.set.WORKBENCH_PEER_AUTH_FILE=${JSON.stringify(authFile)}`;
    expect(fresh.args).toContain(expectedFlag);
    expect(fresh.args[fresh.args.indexOf(expectedFlag) - 1]).toBe('-c');
    expect(resumed.args).toContain(expectedFlag);
    // Hook flags remain byte-identical (trust hashes preserved).
    const plain = build('codex', 'hello');
    expect(fresh.args.filter(a => a.startsWith('hooks.'))).toEqual(plain.args.filter(a => a.startsWith('hooks.')));
    // Other CLIs never receive Codex shell_environment_policy flags.
    for (const a of ['claude', 'agy', 'pi', 'fake'] as const) {
      const l = buildLaunch({ agent: a, sessionId: 'sid', prompt: 'hi', stateDir, peerAuthFile: authFile });
      expect(l.args.join(' ')).not.toContain('shell_environment_policy');
    }
  });

  it('strips embedded NUL bytes from prompt and instructions so Windows CreateProcessW never truncates delegated prompts', () => {
    const poisoned = '你是任务「我要把 \u0000Shoal 演进为我的「个人 \u0000A\u0000I…」请来的独立评审者。\n\n## 任务\n完整正文';
    for (const a of ['claude', 'codex', 'agy'] as const) {
      const l = buildLaunch({ agent: a, sessionId: 'sid-nul', prompt: poisoned, instructions: '规则\u0000正文', stateDir });
      for (const arg of l.args) {
        expect(arg).not.toContain('\u0000');
      }
      if (l.verbatimArgs) expect(l.verbatimArgs).not.toContain('\u0000');
      expect(l.args.join('\n')).toContain('完整正文');
    }
  });

  it('generates collision-free per-session agy --log-file paths and prunes old/excess logs while keeping active files', () => {
    const t = Date.UTC(2026, 11, 22, 11, 6, 49);
    const f1 = agySessionLogFile(stateDir, 'sess-aaa', t);
    const f2 = agySessionLogFile(stateDir, 'sess-bbb', t);
    expect(f1).not.toBe(f2);
    expect(path.dirname(f1)).toBe(agyLogsDir(stateDir));
    expect(path.basename(f1)).toMatch(/^cli-\d{8}_\d{6}-sess-aaa\.log$/);

    const launch = buildLaunch({ agent: 'agy', sessionId: 'sess-aaa', prompt: '', stateDir, logFile: f1 });
    const idx = launch.args.indexOf('--log-file');
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(launch.args[idx + 1]).toBe(f1);

    const oldFile = agySessionLogFile(stateDir, 'old-one', t - 48 * 3600_000);
    fs.writeFileSync(f1, 'active');
    fs.writeFileSync(oldFile, 'expired');
    fs.writeFileSync(f2, 'fresh');
    const oldDate = new Date(t - 48 * 3600_000);
    fs.utimesSync(f1, oldDate, oldDate);
    fs.utimesSync(oldFile, oldDate, oldDate);

    pruneAgyLogs(stateDir, { activeFiles: new Set([f1]), now: t, maxAgeMs: 24 * 3600_000, maxFiles: 10 });
    expect(fs.existsSync(f1)).toBe(true);
    expect(fs.existsSync(f2)).toBe(true);
    expect(fs.existsSync(oldFile)).toBe(false);
  });
});
