import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import type { AgentKind, CliToolInfo, PermissionMode, ReasoningEffort } from '../shared/protocol.ts';
import { isValidAgyModel, isValidModelForAgent, isValidReasoningEffort, stripUnsafeControlChars } from '../shared/protocol.ts';
import { buildSafeProcessLaunch, findExecutableWin, isCmdBatchPath, unwrapNpmCmdShim } from './cliRegistry.ts';
import { findExecutable } from './platform.ts';

// Hook commands go through shells that quote badly (agy uses `cmd /c`), so a path with spaces falls back to its
// 8.3 short form when the volume has one. Shorten only the directory when the filename has no spaces: `%~sI` on a >8-char
// filename like `statusline.mjs` produces `STATUS~1.MJS`, and Node's ESM loader rejects uppercase `.MJS`.
export function shortPath(p: string): string {
  if (!p.includes(' ') || process.platform !== 'win32') return p;
  // Verbatim: Node would otherwise escape the quotes as \" and cmd reads them literally.
  // execFileSync honours windowsVerbatimArguments (it is a spawnSync option) though its typings leave it out.
  const opts = { encoding: 'utf8' as const, windowsHide: true, windowsVerbatimArguments: true };
  const shorten = (target: string) =>
    execFileSync('cmd.exe', ['/d', '/c', `for %I in ("${target}") do @echo %~sI`], opts).trim();
  try {
    const base = path.basename(p);
    if (!base.includes(' ')) {
      const dir = shorten(path.dirname(p));
      const kept = dir ? path.join(dir, base) : '';
      if (kept && !kept.includes(' ') && fs.existsSync(kept)) return kept;
    }
    const out = shorten(p);
    if (!out || !fs.existsSync(out)) return p;
    const origExt = path.extname(p);
    const outExt = path.extname(out);
    if (origExt && outExt && origExt.toLowerCase() === outExt.toLowerCase() && origExt !== outExt) {
      const fixed = out.slice(0, -outExt.length) + origExt;
      if (fs.existsSync(fixed)) return fixed;
    }
    return out;
  } catch {
    return p;
  }
}

export const ROOT = path.resolve(import.meta.dirname, '..');
const READONLY_GUARD = shortPath(path.join(ROOT, 'hooks', 'readonly-guard.mjs')).replaceAll('\\', '/');
export const NOTIFY = shortPath(path.join(ROOT, 'hooks', 'notify.mjs')).replaceAll('\\', '/');
const STATUSLINE = shortPath(path.join(ROOT, 'hooks', 'statusline.mjs')).replaceAll('\\', '/');
// The desktop app's hooks run on its bundled Node: the user's machine may have none on PATH. A checkout keeps `node`.
export const NODE = process.env.WORKBENCH_BUNDLED === '1' ? shortPath(process.execPath).replaceAll('\\', '/') : 'node';
const FAKE_AGENT = path.join(ROOT, 'test', 'fixtures', 'fake-agent.mjs');

const appdata = (env: NodeJS.ProcessEnv = process.env) => env.APPDATA ?? '';
const localAppdata = (env: NodeJS.ProcessEnv = process.env) => env.LOCALAPPDATA ?? '';
const claudeExe = (env: NodeJS.ProcessEnv = process.env) => path.join(appdata(env), 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
const codexJs = (env: NodeJS.ProcessEnv = process.env) => path.join(appdata(env), 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
const agyExe = (env: NodeJS.ProcessEnv = process.env) => path.join(localAppdata(env), 'agy', 'bin', 'agy.exe');
const piLauncherJs = (home: string) => path.join(home, '.pi', 'agent', 'bin', 'pi-launcher.js');
const piCmd = (home: string) => path.join(home, '.pi', 'agent', 'bin', 'pi.cmd');

// CLI lookup: on Windows check the default npm / agy install paths first, then fall back to PATH & common dirs;
// on POSIX check PATH first, then usual install locations (a GUI launch may not have the user's PATH).
export interface CliEnv {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
  delimiter?: string; // PATH separator, only overridden by tests that build PATH from Windows temp dirs
}
const firstExisting = (cands: string[]) => cands.find(p => fs.existsSync(p)) ?? null;
const ctx = (c: CliEnv) => ({ platform: c.platform ?? process.platform, env: c.env ?? process.env, home: c.home ?? os.homedir(), delimiter: c.delimiter });

export function resolveClaude(c: CliEnv = {}): string | null {
  const { platform, env, home, delimiter } = ctx(c);
  if (platform === 'win32') {
    const def = claudeExe(env);
    if (fs.existsSync(def)) return def;
    return findExecutableWin('claude', env, home);
  }
  return findExecutable('claude', env, platform, delimiter) ?? firstExisting([
    path.posix.join(home, '.local', 'bin', 'claude'),
    path.posix.join(home, '.claude', 'local', 'claude'),
    '/opt/homebrew/bin/claude',
    '/usr/local/bin/claude',
  ]);
}

export function resolveAgy(c: CliEnv = {}): string | null {
  const { platform, env, home, delimiter } = ctx(c);
  if (platform === 'win32') {
    const def = agyExe(env);
    if (fs.existsSync(def)) return def;
    return findExecutableWin('agy', env, home);
  }
  return findExecutable('agy', env, platform, delimiter) ?? firstExisting([path.posix.join(home, '.local', 'bin', 'agy')]);
}

// Where the codex entry point is: on win32 the default npm codex.js if present, else PATH / common dirs;
// on POSIX whatever `codex` resolves to.
export function resolveCodex(c: CliEnv = {}): string | null {
  const { platform, env, home, delimiter } = ctx(c);
  if (platform === 'win32') {
    const def = codexJs(env);
    if (fs.existsSync(def)) return def;
    return findExecutableWin('codex', env, home);
  }
  return findExecutable('codex', env, platform, delimiter) ?? firstExisting([
    '/opt/homebrew/bin/codex',
    '/usr/local/bin/codex',
    path.posix.join(home, '.local', 'bin', 'codex'),
  ]);
}

// Pi coding agent CLI: on Windows prefer the official managed-install launcher (~/.pi/agent/bin/pi-launcher.js or pi.cmd),
// then PATH / npm shims; on POSIX check PATH first, then ~/.pi/agent/bin/pi and standard bin dirs.
export function resolvePi(c: CliEnv = {}): string | null {
  const { platform, env, home, delimiter } = ctx(c);
  if (platform === 'win32') {
    const managedCmd = piCmd(home);
    if (fs.existsSync(managedCmd)) return managedCmd;
    const managedJs = piLauncherJs(home);
    if (fs.existsSync(managedJs)) return managedJs;
    return findExecutableWin('pi', env, home);
  }
  return findExecutable('pi', env, platform, delimiter) ?? firstExisting([
    path.posix.join(home, '.pi', 'agent', 'bin', 'pi'),
    path.posix.join(home, '.local', 'bin', 'pi'),
    '/opt/homebrew/bin/pi',
    '/usr/local/bin/pi',
  ]);
}

// An npm-installed codex is a symlink (POSIX) or .cmd shim (Windows) to @openai/codex/bin/codex.js: run that on the
// bundled Node directly without cmd.exe. Native binaries and version-manager shims (Volta, mise, asdf) run by path.
export function codexLaunchFor(resolved: string): { file: string; prefix: string[] } {
  const lower = resolved.toLowerCase();
  if (lower.endsWith('.cmd') || lower.endsWith('.bat')) {
    const unwrapped = unwrapNpmCmdShim(resolved);
    if (unwrapped) {
      const uLower = unwrapped.toLowerCase();
      if (uLower.endsWith('.js') || uLower.endsWith('.mjs') || uLower.endsWith('.cjs')) {
        return { file: process.execPath, prefix: [unwrapped] };
      }
      return { file: unwrapped, prefix: [] };
    }
    return { file: resolved, prefix: [] };
  }
  let real = resolved;
  try { real = fs.realpathSync(resolved); } catch { /* keep as is */ }
  const rLower = real.toLowerCase();
  return (rLower.endsWith('.js') || rLower.endsWith('.mjs') || rLower.endsWith('.cjs'))
    ? { file: process.execPath, prefix: [real] }
    : { file: resolved, prefix: [] };
}

export function codexLaunch(c: CliEnv = {}): { file: string; prefix: string[] } {
  const { platform, env } = ctx(c);
  if (platform === 'win32') {
    const found = resolveCodex(c);
    return found ? codexLaunchFor(found) : { file: process.execPath, prefix: [codexJs(env)] };
  }
  const found = resolveCodex(c);
  return found ? codexLaunchFor(found) : { file: 'codex', prefix: [] };
}

const CLAUDE_EVENTS = ['SessionStart', 'UserPromptSubmit', 'Stop', 'StopFailure', 'Notification', 'PermissionRequest'];
// Scoped to interactive-question/plan tools so PostToolUse/PostToolUseFailure never fire on routine Read/Bash/Edit calls.
const CLAUDE_POST_TOOL_EVENTS = ['PostToolUse', 'PostToolUseFailure'];
const CLAUDE_POST_TOOL_MATCHER = 'AskUserQuestion|ExitPlanMode';
const CODEX_EVENTS = ['SessionStart', 'UserPromptSubmit', 'Stop', 'PermissionRequest'];
const AGY_EVENTS = ['SessionStart', 'PreInvocation', 'PostInvocation', 'Stop'];

const UNSAFE_HOOK_NODE_RE = /[\s'"`$%&|;<>()^!]/;
const UNSAFE_HOOK_SCRIPT_RE = /['"`$%]/;

// When NODE or the hook script path contains spaces or shell/TOML metacharacters (e.g. bundled desktop installed
// under `D:\Program Files\Shoal` on a volume without 8.3 short paths, or a username like `O'Brien`), quoting
// `"node.exe" "notify.mjs"` breaks Windows PowerShell (Codex hooks), TOML single-quoted strings, or `cmd /c`.
// Fall back to the PATH-resolved `<stateDir>/bin/shoal-hook` wrapper which has zero paths, spaces, or quotes.
export function formatHookCommand(agent: string, ev: string, node = NODE, notify = NOTIFY): string {
  if (UNSAFE_HOOK_NODE_RE.test(node) || UNSAFE_HOOK_SCRIPT_RE.test(notify)) return `shoal-hook ${agent} ${ev}`;
  return `${node} "${notify}" ${agent} ${ev}`;
}
export function formatStatusLineCommand(agent: string, node = NODE, statusline = STATUSLINE): string {
  if (UNSAFE_HOOK_NODE_RE.test(node) || UNSAFE_HOOK_SCRIPT_RE.test(statusline)) return `shoal-statusline ${agent}`;
  return `${node} "${statusline}" ${agent}`;
}
// PreToolUse guard of delegated reviewers and advisors (see hooks/readonly-policy.mjs).
export function formatReadOnlyGuardCommand(agent: string, node = NODE, guard = READONLY_GUARD): string {
  if (UNSAFE_HOOK_NODE_RE.test(node) || UNSAFE_HOOK_SCRIPT_RE.test(guard)) return `shoal-readonly-guard ${agent}`;
  return `${node} "${guard}" ${agent}`;
}
const hookCmd = (agent: string, ev: string) => formatHookCommand(agent, ev);
// agy hooks and statusLine always invoke the PATH-resolved `shoal-hook` / `shoal-statusline` wrappers in `<stateDir>/bin`,
// so spaces in the workbench install path or user directory never break `cmd /c` quoting.
export const agyUsable = () => true;

// Claude saves a conversation as <config>/projects/<cwd slug>/<uuid>.jsonl once a prompt is sent; read-only check.
export function claudeConversationExists(id: string): boolean {
  const dir = path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude'), 'projects');
  let slugs: string[];
  try {
    slugs = fs.readdirSync(dir);
  } catch {
    return false;
  }
  return slugs.some(d => fs.existsSync(path.join(dir, d, `${id}.jsonl`)));
}

// The status line command claude would run without our --settings: the first of the project's local and shared settings
// and the user's settings that has a command-type statusLine (undefined when none). Never throws.
export function userStatusLine(cwd: string): string | undefined {
  const files = [
    path.join(cwd, '.claude', 'settings.local.json'),
    path.join(cwd, '.claude', 'settings.json'),
    path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude'), 'settings.json'),
  ];
  for (const f of files) {
    try {
      const sl = JSON.parse(fs.readFileSync(f, 'utf8'))?.statusLine;
      if (sl?.type === 'command' && typeof sl.command === 'string' && sl.command.trim()) return sl.command;
    } catch { /* missing or unreadable */ }
  }
  return undefined;
}

// The status line command agy would run without our --settings (from ~/.gemini/antigravity-cli/settings.json, or
// AGY_CONFIG_DIR in tests). When the user has none, stack_with_default stays true so agy keeps its built-in status line.
export function agyUserStatusLine(): { command?: string; stackWithDefault: boolean; padding: number } {
  const file = path.join(process.env.AGY_CONFIG_DIR ?? path.join(os.homedir(), '.gemini', 'antigravity-cli'), 'settings.json');
  try {
    const sl = JSON.parse(fs.readFileSync(file, 'utf8'))?.statusLine;
    if (sl && typeof sl === 'object' && !Array.isArray(sl)) {
      const cmd = sl.enabled !== false && (sl.type === undefined || sl.type === 'command') && typeof sl.command === 'string' && sl.command.trim()
        ? sl.command.trim().replace(/^~(?=[/\\])/, os.homedir())
        : undefined;
      if (cmd) {
        return {
          command: cmd,
          stackWithDefault: sl.stack_with_default === true,
          padding: typeof sl.padding === 'number' && Number.isFinite(sl.padding) ? sl.padding : 0,
        };
      }
    }
  } catch { /* missing or unreadable */ }
  return { stackWithDefault: true, padding: 0 };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AGY_SENDER_RE = /sender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;
const AGY_USER_EXPLICIT_RE = /"source"\s*:\s*"USER_EXPLICIT"/;
const AGY_BRAIN_PATH_RE = /[/\\]brain[/\\]([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[/\\]|$)/i;

export type AgyConversationState =
  | { kind: 'main' }
  | { kind: 'subagent'; parentIds: string[]; hasUserTurn: boolean }
  | { kind: 'missing' };

function readFirstLine(fd: number, maxBytes = 256 * 1024): string {
  const chunk = Buffer.allocUnsafe(16 * 1024);
  const parts: Buffer[] = [];
  let pos = 0;
  while (pos < maxBytes) {
    const n = fs.readSync(fd, chunk, 0, chunk.length, pos);
    if (n <= 0) break;
    const nl = chunk.subarray(0, n).indexOf(0x0a);
    if (nl >= 0) {
      parts.push(Buffer.from(chunk.subarray(0, nl)));
      break;
    }
    parts.push(Buffer.from(chunk.subarray(0, n)));
    pos += n;
  }
  return parts.length ? Buffer.concat(parts).toString('utf8').trim() : '';
}

// Inspects <AGY_CONFIG_DIR>/brain/<id>/.system_generated/logs/transcript*.jsonl.
// User conversations start with source=USER_EXPLICIT; subagents and non-forked swarm workers start with source=SYSTEM
// carrying `sender=<parent-uuid>` in their leading system messages. Never throws.
export function agyConversationState(id: string): AgyConversationState {
  if (!UUID_RE.test(id)) return { kind: 'missing' };
  const logsDir = path.join(
    process.env.AGY_CONFIG_DIR ?? path.join(os.homedir(), '.gemini', 'antigravity-cli'),
    'brain', id, '.system_generated', 'logs',
  );
  for (const name of ['transcript.jsonl', 'transcript_full.jsonl']) {
    const file = path.join(logsDir, name);
    let fd: number;
    try {
      fd = fs.openSync(file, 'r');
    } catch {
      continue;
    }
    try {
      const firstLine = readFirstLine(fd);
      if (!firstLine) continue;
      const first = JSON.parse(firstLine) as Record<string, unknown>;
      if (!first || typeof first !== 'object' || Array.isArray(first)) continue;
      if (first.source !== 'SYSTEM' && first.type !== 'SYSTEM_MESSAGE') return { kind: 'main' };

      const parentIds: string[] = [];
      const seen = new Set<string>();
      const collectSenders = (content: unknown) => {
        if (typeof content !== 'string') return;
        for (const m of content.matchAll(AGY_SENDER_RE)) {
          const key = m[1].toLowerCase();
          if (!seen.has(key)) {
            seen.add(key);
            parentIds.push(m[1]);
          }
        }
      };
      collectSenders(first.content);

      const size = fs.fstatSync(fd).size;
      const headLen = Math.min(size, 64 * 1024);
      const headBuf = Buffer.allocUnsafe(headLen);
      const got = fs.readSync(fd, headBuf, 0, headLen, 0);
      const headText = headBuf.subarray(0, got).toString('utf8');
      for (const rawLine of headText.split('\n').slice(1)) {
        const l = rawLine.trim();
        if (!l) continue;
        let obj: Record<string, unknown>;
        try {
          obj = JSON.parse(l) as Record<string, unknown>;
        } catch {
          break;
        }
        if (obj.source !== 'SYSTEM' && obj.type !== 'SYSTEM_MESSAGE') break;
        collectSenders(obj.content);
      }

      let hasUserTurn = AGY_USER_EXPLICIT_RE.test(headText);
      if (!hasUserTurn && size > headLen) {
        const scanLen = Math.min(size, 16 * 1024 * 1024);
        const fullBuf = Buffer.allocUnsafe(scanLen);
        const n = fs.readSync(fd, fullBuf, 0, scanLen, 0);
        hasUserTurn = AGY_USER_EXPLICIT_RE.test(fullBuf.subarray(0, n).toString('utf8'));
      }
      return { kind: 'subagent', parentIds, hasUserTurn };
    } catch {
      continue;
    } finally {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
  return { kind: 'missing' };
}

function resolveAgyMain(startId: string | null | undefined): string | undefined {
  if (!startId || !UUID_RE.test(startId)) return undefined;
  const queue = [startId];
  const seen = new Set([startId.toLowerCase()]);
  while (queue.length && seen.size <= 16) {
    const cur = queue.shift()!;
    const st = agyConversationState(cur);
    if (st.kind === 'main') return cur;
    if (st.kind === 'subagent') {
      // Preserve a worker conversation only when the user already explicitly sent turns inside it.
      if (cur === startId && st.hasUserTurn) return cur;
      for (const p of st.parentIds) {
        const key = p.toLowerCase();
        if (!seen.has(key) && seen.size < 16) {
          seen.add(key);
          queue.push(p);
        }
      }
    }
  }
  return undefined;
}

// Conversation id to pass to `agy --conversation`: prefers the last primary transcript's conversation (recovering from
// historical in-CLI /resume switches or nested `agy -p` SessionStart overwrites) and walks `sender=<parent>` out of
// background subagents / swarm workers back to the main coordinator conversation. Undefined if nothing exists on disk.
export function agyResumeId(native: string | null, transcriptPath: string | undefined): string | undefined {
  const tpId = typeof transcriptPath === 'string' ? transcriptPath.match(AGY_BRAIN_PATH_RE)?.[1] : undefined;
  return resolveAgyMain(tpId) ?? resolveAgyMain(native);
}

export function agyTranscriptFile(id: string): string | undefined {
  if (!UUID_RE.test(id)) return undefined;
  const logsDir = path.join(
    process.env.AGY_CONFIG_DIR ?? path.join(os.homedir(), '.gemini', 'antigravity-cli'),
    'brain', id, '.system_generated', 'logs',
  );
  for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
    const f = path.join(logsDir, name);
    if (fs.existsSync(f)) return f;
  }
  return undefined;
}

export function agyLogsDir(stateDir: string): string {
  return path.join(stateDir, 'agy-logs');
}

// Deterministic per-session `--log-file` path whose `cli-YYYYMMDD_HHMMSS` prefix stays compatible with
// quota.ts `parseAgyLogFileRefMs` while preventing same-second concurrent agy processes from interleaving one file.
export function agySessionLogFile(stateDir: string, sessionId: string, now = Date.now()): string {
  const d = new Date(now);
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48) || 'session';
  return path.join(agyLogsDir(stateDir), `cli-${stamp}-${safeId}.log`);
}

// Bounded cleanup of Shoal-managed agy session logs (they contain prompt text); tolerates Windows EBUSY/EPERM.
export function pruneAgyLogs(
  stateDir: string,
  opts?: { maxAgeMs?: number; maxFiles?: number; activeFiles?: ReadonlySet<string>; now?: number },
): void {
  const dir = agyLogsDir(stateDir);
  if (!fs.existsSync(dir)) return;
  const now = opts?.now ?? Date.now();
  const maxAgeMs = opts?.maxAgeMs ?? 24 * 60 * 60 * 1000;
  const maxFiles = opts?.maxFiles ?? 64;
  const norm = (p: string) => {
    const r = path.resolve(p);
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  const active = new Set([...(opts?.activeFiles ?? [])].map(norm));
  const files: { full: string; mtimeMs: number }[] = [];
  try {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile() || !/^cli-.*\.log$/i.test(ent.name)) continue;
      const full = path.join(dir, ent.name);
      if (active.has(norm(full))) continue;
      try {
        const st = fs.statSync(full);
        files.push({ full, mtimeMs: st.mtimeMs });
      } catch { /* vanished */ }
    }
  } catch {
    return;
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (i >= maxFiles || now - f.mtimeMs > maxAgeMs) {
      try { fs.rmSync(f.full, { force: true }); } catch { /* locked by live process */ }
    }
  }
}

// Conversation id to pass to `claude --resume`: the recorded id if its file exists; otherwise the transcript the last
// hook reported (records saved before in-CLI /resume switches were tracked still hold the launch id).
export function claudeResumeId(native: string | null, transcriptPath: string | undefined): string | undefined {
  if (native && claudeConversationExists(native)) return native;
  if (typeof transcriptPath !== 'string' || !transcriptPath) return undefined;
  const file = transcriptPath.replace(/^\\\\\?\\/, '');
  const id = path.basename(file, '.jsonl');
  return UUID_RE.test(id) && fs.existsSync(file) ? id : undefined;
}

// Pi saves sessions under <PI_CODING_AGENT_SESSION_DIR | PI_CODING_AGENT_DIR/sessions | ~/.pi/agent/sessions>/<cwd-slug>/*_<uuid>.jsonl.
function piSessionsRoot(): string {
  if (process.env.PI_CODING_AGENT_SESSION_DIR) return process.env.PI_CODING_AGENT_SESSION_DIR;
  const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent');
  return path.join(agentDir, 'sessions');
}

export function piConversationExists(id: string): boolean {
  const root = piSessionsRoot();
  const needle = `_${id}.jsonl`;
  let dirs: string[];
  try {
    dirs = fs.readdirSync(root);
  } catch {
    return false;
  }
  for (const d of dirs) {
    const fullDir = path.join(root, d);
    try {
      const files = fs.readdirSync(fullDir);
      if (files.some((f) => f === `${id}.jsonl` || f.endsWith(needle))) return true;
    } catch { /* ignore non-dir */ }
  }
  return false;
}

// Target to pass to `pi --session`: prefers an existing transcript file path, falling back to the recorded session UUID.
export function piResumeId(native: string | null, transcriptPath: string | undefined): string | undefined {
  if (typeof transcriptPath === 'string' && transcriptPath) {
    const clean = transcriptPath.replace(/^\\\\\?\\/, '');
    if (fs.existsSync(clean)) return clean;
  }
  if (native && piConversationExists(native)) return native;
  return undefined;
}

export function availableAgents(): AgentKind[] {
  const out: AgentKind[] = [];
  const claude = resolveClaude(), codex = resolveCodex(), agy = resolveAgy(), pi = resolvePi();
  if (claude && fs.existsSync(claude)) out.push('claude');
  if (codex && fs.existsSync(codex)) out.push('codex');
  if (agy && fs.existsSync(agy) && agyUsable()) out.push('agy');
  if (pi && fs.existsSync(pi)) out.push('pi');
  if (process.env.WORKBENCH_FAKE_AGENT === '1') out.push('fake');
  return out;
}

function writeNodeShim(binDir: string, name: string, scriptName: string): void {
  const bundled = process.env.WORKBENCH_BUNDLED === '1';
  const winFallback = bundled ? `"${process.execPath.replaceAll('%', '%%')}"` : 'node';
  const posixFallback = bundled ? `'${process.execPath.replaceAll("'", "'\\''")}'` : 'node';

  const cmd = [
    '@echo off',
    'if defined WORKBENCH_NODE (',
    `  "%WORKBENCH_NODE%" "%~dp0${scriptName}" %*`,
    ') else (',
    `  ${winFallback} "%~dp0${scriptName}" %*`,
    ')',
    '',
  ].join('\r\n');
  fs.writeFileSync(path.join(binDir, `${name}.cmd`), cmd, 'utf8');

  // Strict LF line endings so Git Bash / POSIX shells execute without '\r' errors.
  // Convert DIR via cygpath -w under Git Bash / MSYS2 when present so MSYS_NO_PATHCONV=1 still hands Windows Node a valid path.
  const sh = [
    '#!/bin/sh',
    'DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)',
    'if command -v cygpath >/dev/null 2>&1; then',
    '  DIR=$(cygpath -w "$DIR")',
    'fi',
    'if [ -n "$WORKBENCH_NODE" ]; then',
    `  exec "$WORKBENCH_NODE" "$DIR/${scriptName}" "$@"`,
    'fi',
    `exec ${posixFallback} "$DIR/${scriptName}" "$@"`,
    '',
  ].join('\n');
  const shFile = path.join(binDir, name);
  fs.writeFileSync(shFile, sh, 'utf8');
  if (process.platform !== 'win32') {
    try { fs.chmodSync(shFile, 0o755); } catch { /* ignore */ }
  }
}

// Workspace folder that adds the read-only guard hook to an agy session.
export const AGY_READONLY_DIR = 'agy-readonly';

// Writes the per-agent hook config files and shoal CLI/hook shims into the state dir (idempotent).
export function writeHookFiles(stateDir: string): void {
  const binDir = path.join(stateDir, 'bin');
  const collabDir = path.join(stateDir, 'collab');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(collabDir, { recursive: true });

  for (const script of ['shoal-cli.mjs', 'notify.mjs', 'statusline.mjs', 'pi-extension.mjs', 'readonly-guard.mjs', 'readonly-policy.mjs']) {
    const src = path.join(ROOT, 'hooks', script);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(binDir, script));
  }
  writeNodeShim(binDir, 'shoal', 'shoal-cli.mjs');
  writeNodeShim(binDir, 'shoal-hook', 'notify.mjs');
  writeNodeShim(binDir, 'shoal-statusline', 'statusline.mjs');
  writeNodeShim(binDir, 'shoal-readonly-guard', 'readonly-guard.mjs');

  const hooks: Record<string, unknown> = {};
  for (const ev of CLAUDE_EVENTS) hooks[ev] = [{ hooks: [{ type: 'command', command: hookCmd('claude', ev), timeout: 5 }] }];
  for (const ev of CLAUDE_POST_TOOL_EVENTS) {
    hooks[ev] = [{ matcher: CLAUDE_POST_TOOL_MATCHER, hooks: [{ type: 'command', command: hookCmd('claude', ev), timeout: 5 }] }];
  }
  // Claude reports its subscription rate limits only to the status line command. This one replaces the user's own
  // (--settings wins), so it runs that for us: see userStatusLine and hooks/statusline.mjs.
  const statusLine = { type: 'command', command: formatStatusLineCommand('claude') };
  fs.writeFileSync(path.join(stateDir, 'claude-hooks.json'), JSON.stringify({ hooks, statusLine }, null, 2));
  // Delegated reviewers and advisors load these files instead: the same hooks plus the read-only guard on every tool.
  // Both CLIs let the call through when a hook times out, so the limit leaves room for a slow Node start.
  const guard = (command: string) => [{ matcher: '*', hooks: [{ type: 'command', command, timeout: 60 }] }];
  fs.writeFileSync(
    path.join(stateDir, 'claude-readonly-hooks.json'),
    JSON.stringify({ hooks: { ...hooks, PreToolUse: guard(formatReadOnlyGuardCommand('claude')) }, statusLine }, null, 2),
  );

  // Earlier versions synced a shoal-collab skill for agy; it now gets its instructions like the other CLIs (see buildLaunch).
  fs.rmSync(path.join(stateDir, 'agy-hooks', '.agents', 'skills', 'shoal-collab'), { recursive: true, force: true });

  // agy executes hook and statusLine commands through `cmd /c` (Windows) or `sh -c` (POSIX), where quoted paths with
  // spaces break `cmd /c` parsing. Running the PATH-resolved `shoal-hook` / `shoal-statusline` wrappers in `<stateDir>/bin`
  // keeps the commands free of paths, spaces, and quotes on every install location.
  const agy: Record<string, unknown> = {};
  for (const ev of AGY_EVENTS) agy[ev] = [{ type: 'command', command: `shoal-hook agy ${ev}`, timeout: 5 }];
  const dir = path.join(stateDir, 'agy-hooks', '.agents');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'hooks.json'), JSON.stringify({ workbench: agy }, null, 2));
  // A folder of its own, so ordinary agy sessions do not start the guard on every tool call.
  const guardDir = path.join(stateDir, AGY_READONLY_DIR, '.agents');
  fs.mkdirSync(guardDir, { recursive: true });
  fs.writeFileSync(
    path.join(guardDir, 'hooks.json'),
    JSON.stringify({ 'workbench-readonly': { PreToolUse: guard('shoal-readonly-guard agy') } }, null, 2),
  );
  const agySl = agyUserStatusLine();
  const agyStatusLine = {
    type: 'command',
    command: 'shoal-statusline agy',
    enabled: true,
    stack_with_default: agySl.stackWithDefault,
    padding: agySl.padding,
  };
  fs.writeFileSync(path.join(stateDir, 'agy-settings.json'), JSON.stringify({ statusLine: agyStatusLine }, null, 2));
  // The deny rule holds even if agy cannot run the guard (it lets a call through when a hook fails to start).
  fs.writeFileSync(
    path.join(stateDir, 'agy-readonly-settings.json'),
    JSON.stringify({ statusLine: agyStatusLine, permissions: { deny: ['write_file(*)'] } }, null, 2),
  );
}

export function preparePrompt(prompt: string, sessionId: string, stateDir: string): string {
  let p = stripUnsafeControlChars(prompt);
  if (p.length > 8000) {
    const file = path.join(stateDir, 'prompts', `${sessionId}.md`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, p);
    p = `请先阅读 ${file} 中的任务说明，然后按说明执行。`;
  }
  return p.startsWith('-') ? ` ${p}` : p;
}

export interface Launch {
  file: string;
  args: string[];
  verbatimArgs?: string; // used on Windows for non-npm .cmd/.bat scripts via cmd.exe /d /s /c
  nativeSessionId: string | null; // known at spawn for claude and when resuming
}

// Default full-permission flags for deep-adapted CLIs (omitted when permissionMode === 'normal').
// Flags checked against local --help: claude 2.1.310, codex 0.167.0 (top level and `resume`), agy 1.5.3, pi 1.9.0.
export const FULL_ACCESS = {
  claude: '--dangerously-skip-permissions',
  codex: '--dangerously-bypass-approvals-and-sandbox',
  agy: '--dangerously-skip-permissions',
  pi: '--approve',
} as const;

export type CodexUserDeveloperInstructionsResult =
  | { status: 'none' }
  | { status: 'ok'; value: string; configKey: string }
  | { status: 'unparseable'; reason: string };

// Guard against Windows CreateProcess 32,767 UTF-16 char full command-line limit (leaves headroom for quoting/env).
const MAX_WIN_CMDLINE_CHARS = 30_000;

export function estimateWindowsCmdLineChars(file: string, args: readonly string[]): number {
  const quoteLen = (s: string): number => {
    if (!s) return 2;
    let extra = 2; // surrounding quotes
    let bs = 0;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === '\\') {
        bs++;
      } else if (ch === '"') {
        extra += bs + 1;
        bs = 0;
      } else {
        bs = 0;
      }
    }
    extra += bs; // trailing backslashes before closing quote
    return s.length + extra;
  };
  let total = quoteLen(file);
  for (const a of args) total += 1 + quoteLen(a);
  return total;
}

let codexDevInstrCache: { file: string; mtimeMs: number; size: number; result: CodexUserDeveloperInstructionsResult } | null = null;

function formatCodexTomlKeySegment(seg: string): string {
  return /^[A-Za-z0-9_-]+$/.test(seg) ? seg : JSON.stringify(seg);
}

// Reads user-defined developer_instructions from ~/.codex/config.toml (top-level or active profile;
// project-local .codex/config.toml is not merged) so Shoal can safely merge rather than silently skip
// or clobber it. Returns 'unparseable' on malformed TOML or unsupported non-string forms (circuit-breaker).
export function readCodexUserDeveloperInstructions(): CodexUserDeveloperInstructionsResult {
  const file = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'config.toml');
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      codexDevInstrCache = null;
      return { status: 'none' };
    }
    return { status: 'unparseable', reason: `无法访问 Codex config.toml：${(e as Error).message}` };
  }
  if (
    codexDevInstrCache &&
    codexDevInstrCache.file === file &&
    codexDevInstrCache.mtimeMs === st.mtimeMs &&
    codexDevInstrCache.size === st.size
  ) {
    return codexDevInstrCache.result;
  }

  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    return { status: 'unparseable', reason: `读取 Codex config.toml 失败：${(e as Error).message}` };
  }

  const save = (result: CodexUserDeveloperInstructionsResult): CodexUserDeveloperInstructionsResult => {
    codexDevInstrCache = { file, mtimeMs: st.mtimeMs, size: st.size, result };
    return result;
  };

  const { statements, malformed } = normalizeTomlStatements(raw);
  if (malformed) {
    return save({ status: 'unparseable', reason: 'Codex config.toml 存在语法错误或未闭合分隔符，跳过 developer_instructions 合并注入' });
  }

  let section: string[] = [];
  let activeProfile: string | undefined;
  let topLevelValue: string | undefined;
  const profileValues = new Map<string, string>();
  const unparseableProfiles = new Set<string>();

  for (const stmt of statements) {
    if (stmt.startsWith('[[')) {
      if (!stmt.endsWith(']]')) {
        return save({ status: 'unparseable', reason: 'Codex config.toml 存在非法数组表头，跳过 developer_instructions 合并注入' });
      }
      section = splitTomlPath(stmt.slice(2, -2).trim());
      continue;
    }
    if (stmt.startsWith('[')) {
      if (!stmt.endsWith(']')) {
        return save({ status: 'unparseable', reason: 'Codex config.toml 存在非法表头，跳过 developer_instructions 合并注入' });
      }
      section = splitTomlPath(stmt.slice(1, -1).trim());
      continue;
    }
    const pair = splitTopLevel(stmt, '=');
    if (pair.length !== 2) {
      return save({ status: 'unparseable', reason: 'Codex config.toml 存在无法解析的语句，跳过 developer_instructions 合并注入' });
    }
    const keyPath = [...section, ...splitTomlPath(pair[0].trim())];
    const rhs = pair[1].trim();
    if (keyPath.length === 1 && keyPath[0] === 'profile') {
      const p = parseTomlString(rhs);
      if (p !== null) activeProfile = p;
      continue;
    }
    if (keyPath.length === 1 && keyPath[0] === 'developer_instructions') {
      const parsed = parseTomlString(rhs);
      if (parsed === null) {
        return save({ status: 'unparseable', reason: 'Codex config.toml 的 developer_instructions 不是标准 TOML 字符串，跳过合并注入' });
      }
      topLevelValue = parsed;
      continue;
    }
    if (keyPath.length === 3 && keyPath[0] === 'profiles' && keyPath[2] === 'developer_instructions') {
      const parsed = parseTomlString(rhs);
      if (parsed === null) {
        unparseableProfiles.add(keyPath[1]);
      } else {
        profileValues.set(keyPath[1], parsed);
      }
    }
  }

  if (activeProfile) {
    if (unparseableProfiles.has(activeProfile)) {
      return save({ status: 'unparseable', reason: `Codex profile "${activeProfile}" 的 developer_instructions 无法解析，跳过合并注入` });
    }
    const profVal = profileValues.get(activeProfile);
    if (profVal !== undefined) {
      return save({
        status: 'ok',
        value: profVal,
        configKey: `profiles.${formatCodexTomlKeySegment(activeProfile)}.developer_instructions`,
      });
    }
  }
  if (topLevelValue !== undefined) {
    return save({ status: 'ok', value: topLevelValue, configKey: 'developer_instructions' });
  }
  return save({ status: 'none' });
}

// True when the user's Codex config.toml sets developer_instructions itself (or cannot be safely parsed).
export function codexHasUserDeveloperInstructions(): boolean {
  return readCodexUserDeveloperInstructions().status !== 'none';
}

function writeFileAtomicallyIfChanged(target: string, content: string): void {
  try {
    if (fs.existsSync(target) && fs.readFileSync(target, 'utf8') === content) return;
  } catch { /* fall through to write */ }
  const tmpFile = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpFile, content, 'utf8');
  try {
    fs.renameSync(tmpFile, target);
  } catch {
    try { fs.unlinkSync(tmpFile); } catch { /* ignore */ }
    // On Windows renameSync may fail with EPERM/EBUSY when AV or another process holds the target.
    // Never silently keep stale content: verify equality first, otherwise fall back to direct overwrite.
    try {
      if (fs.existsSync(target) && fs.readFileSync(target, 'utf8') === content) return;
    } catch { /* fall through to direct write */ }
    fs.writeFileSync(target, content, 'utf8');
  }
}

interface ParsedCodexShellEnvPolicy {
  inherit?: string;
  ignoreDefaultExcludes?: boolean;
  exclude?: string[];
  includeOnly?: string[];
  filters: Map<string, string>;
  set: Map<string, string>;
  parseError?: boolean;
}

export interface CodexPeerAuthPolicyResult {
  allowSet: boolean;
  needsAuthFile: boolean;
  reason?: string;
}

// Collapses TOML multi-line basic ("""...""") and literal ('''...''') strings into single-line quoted
// representations while stripping comments outside strings, so table headers and keys inside multi-line
// strings can never corrupt line-based statement parsing.
function normalizeTomlStatements(toml: string): { statements: string[]; malformed: boolean } {
  const statements: string[] = [];
  let cur = '';
  let quote: '"' | "'" | '"""' | "'''" | null = null;
  let escaped = false;
  let headerDepth: 0 | 1 | 2 = 0;
  let headerClosed = false;
  const bracketStack: Array<'[' | '{'> = [];

  const flush = () => {
    const trimmed = cur.trim();
    if (trimmed) statements.push(trimmed);
    cur = '';
    headerClosed = false;
  };

  for (let i = 0; i < toml.length; i++) {
    const ch = toml[i];
    if (quote === '"""') {
      if (escaped) {
        escaped = false;
        // TOML line-ending backslash trims newline and any following whitespace/newlines.
        if (ch === '\n' || ch === '\r' || ch === ' ' || ch === '\t') {
          let j = i;
          while (j < toml.length && (toml[j] === ' ' || toml[j] === '\t' || toml[j] === '\r')) j++;
          if (toml[j] === '\n') {
            j++;
            while (j < toml.length && (toml[j] === ' ' || toml[j] === '\t' || toml[j] === '\r' || toml[j] === '\n')) j++;
            i = j - 1;
            continue;
          }
        }
        cur += `\\${ch}`;
        continue;
      }
      if (ch === '\\') { escaped = true; continue; }
      if (toml.startsWith('"""', i)) {
        quote = null;
        cur += '"';
        i += 2;
        continue;
      }
      if (ch === '"') cur += '\\"';
      else if (ch === '\n') cur += '\\n';
      else if (ch === '\r') { /* ignore */ }
      else cur += ch;
      continue;
    }
    if (quote === "'''") {
      if (toml.startsWith("'''", i)) {
        quote = null;
        cur += '"';
        i += 2;
        continue;
      }
      if (ch === '\\') cur += '\\\\';
      else if (ch === '"') cur += '\\"';
      else if (ch === '\n') cur += '\\n';
      else if (ch === '\r') { /* ignore */ }
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      cur += ch;
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '"') quote = null;
      else if (ch === '\n') return { statements, malformed: true };
      continue;
    }
    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = null;
      else if (ch === '\n') return { statements, malformed: true };
      continue;
    }

    // Outside any string:
    if (toml.startsWith('"""', i)) {
      quote = '"""';
      cur += '"';
      i += 2;
      if (toml[i + 1] === '\r' && toml[i + 2] === '\n') i += 2;
      else if (toml[i + 1] === '\n') i += 1;
      continue;
    }
    if (toml.startsWith("'''", i)) {
      quote = "'''";
      cur += '"';
      i += 2;
      if (toml[i + 1] === '\r' && toml[i + 2] === '\n') i += 2;
      else if (toml[i + 1] === '\n') i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '#') {
      while (i + 1 < toml.length && toml[i + 1] !== '\n') i++;
      continue;
    }
    if (ch === '\r') continue;
    if (ch === '\n') {
      if (headerDepth !== 0) return { statements, malformed: true };
      if (bracketStack.length === 0) flush();
      else cur += ' ';
      continue;
    }
    if (headerClosed) {
      if (ch === ' ' || ch === '\t') continue;
      return { statements, malformed: true };
    }
    if (headerDepth === 0 && bracketStack.length === 0 && ch === '[' && cur.trim() === '') {
      // Table header `[...]` or array-of-tables `[[...]]` starts a fresh line statement.
      if (toml.startsWith('[[', i)) {
        headerDepth = 2;
        cur += '[[';
        i += 1;
      } else {
        headerDepth = 1;
        cur += '[';
      }
      continue;
    }
    if (headerDepth > 0) {
      if (headerDepth === 2 && toml.startsWith(']]', i)) {
        headerDepth = 0;
        headerClosed = true;
        cur += ']]';
        i += 1;
        continue;
      }
      if (headerDepth === 1 && ch === ']') {
        headerDepth = 0;
        headerClosed = true;
        cur += ']';
        continue;
      }
      if (ch === '[' || ch === ']' || ch === '{' || ch === '}') {
        return { statements, malformed: true };
      }
      cur += ch;
      continue;
    }
    if (ch === '[' || ch === '{') {
      bracketStack.push(ch);
      cur += ch;
      continue;
    }
    if (ch === ']' || ch === '}') {
      const expected = ch === ']' ? '[' : '{';
      if (bracketStack.length === 0 || bracketStack[bracketStack.length - 1] !== expected) {
        return { statements, malformed: true };
      }
      bracketStack.pop();
      cur += ch;
      continue;
    }
    cur += ch;
  }
  if (headerDepth !== 0) return { statements, malformed: true };
  flush();
  return { statements, malformed: quote !== null || bracketStack.length !== 0 };
}

function parseTomlString(raw: string): string | null {
  const s = raw.trim();
  if (s.length < 2) return null;
  if (s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1);
  if (s.startsWith('"') && s.endsWith('"')) {
    try {
      // Support TOML 8-digit \UXXXXXXXX unicode escapes in addition to JSON's \uXXXX.
      const normalized = s.replace(/((?:^|[^\\])(?:\\\\)*)\\U([0-9a-fA-F]{8})/g, (_m, pre: string, hex: string) => {
        const cp = parseInt(hex, 16);
        if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) throw new Error('invalid unicode scalar');
        return `${pre}${JSON.stringify(String.fromCodePoint(cp)).slice(1, -1)}`;
      });
      return JSON.parse(normalized) as string;
    } catch {
      return null;
    }
  }
  return null;
}

function parseTomlBool(raw: string): boolean | null {
  const s = raw.trim();
  if (s === 'true') return true;
  if (s === 'false') return false;
  return null;
}

function splitTomlPath(raw: string): string[] {
  const parts: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote === '"') {
      cur += ch;
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '"') quote = null;
    } else if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === '.') {
      if (cur.trim()) parts.push(parseTomlString(cur) ?? cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(parseTomlString(cur) ?? cur.trim());
  return parts;
}

function splitTopLevel(raw: string, sep: ',' | '='): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let depth = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote === '"') {
      cur += ch;
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '"') quote = null;
    } else if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = null;
    } else {
      if (ch === '"' || ch === "'") { quote = ch; cur += ch; }
      else if (ch === '[' || ch === '{') { depth++; cur += ch; }
      else if (ch === ']' || ch === '}') { depth = Math.max(0, depth - 1); cur += ch; }
      else if (depth === 0 && ch === sep) {
        out.push(cur);
        cur = '';
        if (sep === '=') {
          out.push(raw.slice(i + 1));
          return out;
        }
      } else {
        cur += ch;
      }
    }
  }
  out.push(cur);
  return out;
}

function parseTomlStringArray(raw: string): string[] | null {
  const s = raw.trim();
  if (!s.startsWith('[') || !s.endsWith(']')) return null;
  const inner = s.slice(1, -1).trim();
  if (!inner) return [];
  const out: string[] = [];
  for (const item of splitTopLevel(inner, ',')) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const parsed = parseTomlString(trimmed);
    if (parsed === null) return null;
    out.push(parsed);
  }
  return out;
}

function parseTomlInlineEntries(raw: string): Array<[string[], string]> | null {
  const s = raw.trim();
  if (!s.startsWith('{') || !s.endsWith('}')) return null;
  const inner = s.slice(1, -1).trim();
  const out: Array<[string[], string]> = [];
  if (!inner) return out;
  for (const entry of splitTopLevel(inner, ',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const pair = splitTopLevel(trimmed, '=');
    if (pair.length !== 2) return null;
    const keyParts = splitTomlPath(pair[0]);
    if (!keyParts.length) return null;
    out.push([keyParts, pair[1].trim()]);
  }
  return out;
}

function parseTomlInlineStringMap(raw: string): Map<string, string> | null {
  const entries = parseTomlInlineEntries(raw);
  if (!entries) return null;
  const out = new Map<string, string>();
  for (const [keyParts, valRaw] of entries) {
    const k = keyParts.join('.');
    const v = parseTomlString(valRaw);
    if (!k || v === null) return null;
    out.set(k, v);
  }
  return out;
}

function emptyParsedPolicy(): ParsedCodexShellEnvPolicy {
  return { filters: new Map(), set: new Map() };
}

function setMapCaseInsensitive(map: Map<string, string>, key: string, val: string): void {
  const lower = key.toLowerCase();
  for (const existing of map.keys()) {
    if (existing.toLowerCase() === lower) {
      map.delete(existing);
      break;
    }
  }
  map.set(key, val);
}

function applyPolicyKeyValue(target: ParsedCodexShellEnvPolicy, relPath: string[], rawVal: string): void {
  if (relPath.length === 0) {
    // Whole-section inline table: `shell_environment_policy = { inherit = "none", ... }`
    const entries = parseTomlInlineEntries(rawVal);
    if (!entries) { target.parseError = true; return; }
    for (const [subKey, subVal] of entries) {
      applyPolicyKeyValue(target, subKey, subVal);
    }
    return;
  }
  if (relPath.length === 1) {
    const key = relPath[0];
    if (key === 'inherit') {
      const v = parseTomlString(rawVal);
      if (v === null) { target.parseError = true; return; }
      target.inherit = v;
    } else if (key === 'ignore_default_excludes') {
      const v = parseTomlBool(rawVal);
      if (v === null) { target.parseError = true; return; }
      target.ignoreDefaultExcludes = v;
    } else if (key === 'exclude') {
      const arr = parseTomlStringArray(rawVal);
      if (arr === null) { target.parseError = true; return; }
      target.exclude = arr;
    } else if (key === 'include_only') {
      const arr = parseTomlStringArray(rawVal);
      if (arr === null) { target.parseError = true; return; }
      target.includeOnly = arr;
    } else if (key === 'filters') {
      const map = parseTomlInlineStringMap(rawVal);
      if (!map) { target.parseError = true; return; }
      target.filters.clear();
      for (const [k, v] of map) setMapCaseInsensitive(target.filters, k, v);
    } else if (key === 'set') {
      const map = parseTomlInlineStringMap(rawVal);
      if (!map) { target.parseError = true; return; }
      target.set.clear();
      for (const [k, v] of map) setMapCaseInsensitive(target.set, k, v);
    }
    return;
  }
  if (relPath.length >= 2 && relPath[0] === 'filters') {
    const k = relPath.slice(1).join('.');
    const v = parseTomlString(rawVal);
    if (!k || v === null) { target.parseError = true; return; }
    setMapCaseInsensitive(target.filters, k, v);
    return;
  }
  if (relPath.length >= 2 && relPath[0] === 'set') {
    const k = relPath.slice(1).join('.');
    const v = parseTomlString(rawVal);
    if (!k || v === null) { target.parseError = true; return; }
    setMapCaseInsensitive(target.set, k, v);
  }
}

function mergeParsedPolicy(dst: ParsedCodexShellEnvPolicy, src: ParsedCodexShellEnvPolicy): void {
  if (src.parseError) dst.parseError = true;
  if (src.inherit !== undefined) dst.inherit = src.inherit;
  if (src.ignoreDefaultExcludes !== undefined) dst.ignoreDefaultExcludes = src.ignoreDefaultExcludes;
  if (src.exclude !== undefined) dst.exclude = [...src.exclude];
  if (src.includeOnly !== undefined) dst.includeOnly = [...src.includeOnly];
  for (const [k, v] of src.filters) setMapCaseInsensitive(dst.filters, k, v);
  for (const [k, v] of src.set) setMapCaseInsensitive(dst.set, k, v);
}

function parseCodexConfigDoc(toml: string): {
  profile?: string;
  base: ParsedCodexShellEnvPolicy;
  profiles: Map<string, ParsedCodexShellEnvPolicy>;
  projectTrust: Map<string, string>;
  malformed: boolean;
} {
  const base = emptyParsedPolicy();
  const profiles = new Map<string, ParsedCodexShellEnvPolicy>();
  const projectTrust = new Map<string, string>();
  let profile: string | undefined;
  let section: string[] = [];

  const { statements, malformed } = normalizeTomlStatements(toml);
  for (const clean of statements) {
    if (clean.startsWith('[')) {
      if (clean.startsWith('[[')) {
        section = ['__array__'];
        continue;
      }
      const closeIdx = clean.lastIndexOf(']');
      if (closeIdx > 1) section = splitTomlPath(clean.slice(1, closeIdx));
      continue;
    }
    const pair = splitTopLevel(clean, '=');
    if (pair.length !== 2) {
      if (section[0] === 'shell_environment_policy' || (section[0] === 'profiles' && section[2] === 'shell_environment_policy')) {
        base.parseError = true;
      }
      continue;
    }
    const keyParts = splitTomlPath(pair[0]);
    const rawVal = pair[1].trim();
    const fullPath = [...section, ...keyParts];
    if (fullPath.length === 1 && fullPath[0] === 'profile') {
      const p = parseTomlString(rawVal);
      if (p) profile = p;
      continue;
    }
    if (fullPath[0] === 'projects' && fullPath.length >= 2) {
      const projPath = fullPath[1];
      if (fullPath.length === 3 && fullPath[2] === 'trust_level') {
        const lvl = parseTomlString(rawVal);
        if (projPath && lvl) projectTrust.set(projPath, lvl);
      } else if (fullPath.length === 2 && rawVal.startsWith('{')) {
        const map = parseTomlInlineStringMap(rawVal);
        const lvl = map?.get('trust_level');
        if (projPath && lvl) projectTrust.set(projPath, lvl);
      }
      continue;
    }
    if (fullPath[0] === 'shell_environment_policy') {
      applyPolicyKeyValue(base, fullPath.slice(1), rawVal);
      continue;
    }
    if (fullPath[0] === 'profiles' && fullPath.length === 2 && rawVal.startsWith('{')) {
      // Whole-profile inline table: `[profiles]\nlocked = { shell_environment_policy = { inherit = "none" } }`
      const pName = fullPath[1];
      const entries = parseTomlInlineEntries(rawVal);
      if (!entries) {
        let target = profiles.get(pName);
        if (!target) { target = emptyParsedPolicy(); profiles.set(pName, target); }
        target.parseError = true;
      } else {
        for (const [subKey, subVal] of entries) {
          if (subKey[0] === 'shell_environment_policy') {
            let target = profiles.get(pName);
            if (!target) { target = emptyParsedPolicy(); profiles.set(pName, target); }
            applyPolicyKeyValue(target, subKey.slice(1), subVal);
          }
        }
      }
      continue;
    }
    if (fullPath[0] === 'profiles' && fullPath.length >= 3 && fullPath[2] === 'shell_environment_policy') {
      const pName = fullPath[1];
      let target = profiles.get(pName);
      if (!target) { target = emptyParsedPolicy(); profiles.set(pName, target); }
      applyPolicyKeyValue(target, fullPath.slice(3), rawVal);
    }
  }
  return { profile, base, profiles, projectTrust, malformed };
}

function codexEnvPatternMatches(pattern: string, target: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*').replaceAll('?', '.');
  return new RegExp(`^${escaped}$`, 'i').test(target);
}

function patternExplicitlyBlocksShoal(pattern: string): boolean {
  const p = pattern.trim();
  if (!p) return false;
  if (codexEnvPatternMatches(p, 'WORKBENCH_PEER_AUTH_FILE')) return true;
  if (codexEnvPatternMatches(p, 'WORKBENCH_PORT')) return true;
  // Generic *TOKEN* hygiene should NOT disable the non-secret auth file pointer,
  // whereas an explicit WORKBENCH_PEER_TOKEN exclusion signals intentional Shoal opt-out.
  if (/^workbench/i.test(p) && codexEnvPatternMatches(p, 'WORKBENCH_PEER_TOKEN')) return true;
  return false;
}

// Exact normalized directory match against [projects."<dir>"] trust_level = "trusted", matching Codex 0.169.0
// (trusting a parent workspace directory does NOT implicitly trust nested independent git repositories).
function isCodexDirTrusted(dir: string, projectTrust: Map<string, string>): boolean {
  const norm = (p: string) => {
    const resolved = path.resolve(p).replace(/[\\/]+$/, '');
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const target = norm(dir);
  for (const [rawKey, level] of projectTrust) {
    if (norm(rawKey) === target) {
      return level.trim().toLowerCase() === 'trusted';
    }
  }
  return false;
}

// Evaluates layered Codex config.toml contents (user -> trusted project) to decide:
// 1. `allowSet`: whether Shoal is permitted to inject the non-secret WORKBENCH_PEER_AUTH_FILE pointer
//    via `-c shell_environment_policy.set` (fail-closed on malformed TOML, inherit="none", explicit
//    WORKBENCH_*/wildcard excludes, strict include_only/filters allowlists, or explicit set).
//    Note: Codex applies `set` after `exclude` in its runtime, but we intentionally treat explicit
//    WORKBENCH_* excludes conservatively as a user opt-out boundary.
// 2. `needsAuthFile`: true ONLY when Codex's shell_environment_policy would drop WORKBENCH_PORT or
//    WORKBENCH_PEER_TOKEN from inherited env (so default inherit="all" creates ZERO credential files).
export function evaluateCodexShellEnvPolicy(tomlDocs: string[]): CodexPeerAuthPolicyResult {
  const effective = emptyParsedPolicy();
  const parsedDocs = tomlDocs.map(parseCodexConfigDoc);
  let activeProfile: string | undefined;
  for (const doc of parsedDocs) {
    if (doc.malformed) return { allowSet: false, needsAuthFile: false, reason: 'parse-error' };
    if (doc.profile) activeProfile = doc.profile;
    mergeParsedPolicy(effective, doc.base);
  }
  if (activeProfile) {
    for (const doc of parsedDocs) {
      const pPolicy = doc.profiles.get(activeProfile);
      if (pPolicy) mergeParsedPolicy(effective, pPolicy);
    }
  }
  if (effective.parseError) {
    return { allowSet: false, needsAuthFile: false, reason: 'parse-error' };
  }

  const inherit = (effective.inherit ?? 'all').trim().toLowerCase();
  if (inherit === 'none') {
    return { allowSet: false, needsAuthFile: false, reason: 'inherit=none' };
  }
  for (const key of effective.set.keys()) {
    if (key.trim().toUpperCase() === 'WORKBENCH_PEER_AUTH_FILE') {
      return { allowSet: false, needsAuthFile: false, reason: 'explicit-set' };
    }
  }
  if (effective.exclude?.some(patternExplicitlyBlocksShoal)) {
    return { allowSet: false, needsAuthFile: false, reason: 'exclude' };
  }
  if (effective.includeOnly && effective.includeOnly.length > 0) {
    const allowedByIncludeOnly = effective.includeOnly.some(p => codexEnvPatternMatches(p.trim(), 'WORKBENCH_PEER_AUTH_FILE'));
    if (!allowedByIncludeOnly) {
      return { allowSet: false, needsAuthFile: false, reason: 'include_only' };
    }
  }
  let filtersDropPortOrToken = false;
  if (effective.filters.size > 0) {
    let blockedByFilter = false;
    let exactExcluded = false;
    let hasAnyInclude = false;
    let matchedInclude = false;
    let explicitlyIncluded = false;
    let exactIncluded = false;
    let portIncluded = false;
    let tokenIncluded = false;
    for (const [pat, rawAction] of effective.filters) {
      const p = pat.trim();
      const action = rawAction.trim().toLowerCase();
      if (action === 'exclude') {
        if (patternExplicitlyBlocksShoal(p)) {
          blockedByFilter = true;
          if (!p.includes('*') && !p.includes('?') && codexEnvPatternMatches(p, 'WORKBENCH_PEER_AUTH_FILE')) {
            exactExcluded = true;
          }
        }
        if (codexEnvPatternMatches(p, 'WORKBENCH_PORT') || codexEnvPatternMatches(p, 'WORKBENCH_PEER_TOKEN')) {
          filtersDropPortOrToken = true;
        }
      } else if (action === 'include') {
        hasAnyInclude = true;
        if (codexEnvPatternMatches(p, 'WORKBENCH_PEER_AUTH_FILE')) {
          matchedInclude = true;
          if (p !== '*') explicitlyIncluded = true;
          if (!p.includes('*') && !p.includes('?')) exactIncluded = true;
        }
        if (codexEnvPatternMatches(p, 'WORKBENCH_PORT')) portIncluded = true;
        if (codexEnvPatternMatches(p, 'WORKBENCH_PEER_TOKEN')) tokenIncluded = true;
      }
    }
    if (exactExcluded && !exactIncluded) {
      return { allowSet: false, needsAuthFile: false, reason: 'filters-exclude' };
    }
    if (blockedByFilter && !explicitlyIncluded) {
      return { allowSet: false, needsAuthFile: false, reason: 'filters-exclude' };
    }
    if (hasAnyInclude && !matchedInclude) {
      return { allowSet: false, needsAuthFile: false, reason: 'filters-include-only' };
    }
    if (hasAnyInclude && (!portIncluded || !tokenIncluded)) {
      filtersDropPortOrToken = true;
    }
  }

  const excludeDropsPortOrToken = Boolean(
    effective.exclude?.some(p => codexEnvPatternMatches(p.trim(), 'WORKBENCH_PORT') || codexEnvPatternMatches(p.trim(), 'WORKBENCH_PEER_TOKEN')),
  );
  const includeOnlyDropsPortOrToken = Boolean(
    effective.includeOnly && effective.includeOnly.length > 0 && (
      !effective.includeOnly.some(p => codexEnvPatternMatches(p.trim(), 'WORKBENCH_PORT'))
      || !effective.includeOnly.some(p => codexEnvPatternMatches(p.trim(), 'WORKBENCH_PEER_TOKEN'))
    ),
  );
  const needsAuthFile = inherit === 'core'
    || effective.ignoreDefaultExcludes === false
    || excludeDropsPortOrToken
    || includeOnlyDropsPortOrToken
    || filtersDropPortOrToken;

  return {
    allowSet: true,
    needsAuthFile,
    ...(needsAuthFile ? {} : { reason: 'env-inherited' }),
  };
}

// Reads user ($CODEX_HOME/config.toml) and trusted project (<repo>/.codex/config.toml) Codex config layers (read-only).
// Untrusted project configs are skipped to match Codex's own project trust rules so an untrusted repo cannot weaken user policy.
export function codexPeerAuthPolicy(cwd?: string): CodexPeerAuthPolicyResult {
  const norm = (p: string) => {
    const resolved = path.resolve(p);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const userConfigPath = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'config.toml');
  const docs: string[] = [];
  const seen = new Set<string>([norm(userConfigPath)]);
  let projectTrust = new Map<string, string>();
  try {
    const userRaw = fs.readFileSync(userConfigPath, 'utf8');
    docs.push(userRaw);
    const parsedUser = parseCodexConfigDoc(userRaw);
    if (parsedUser.malformed) return { allowSet: false, needsAuthFile: false, reason: 'parse-error' };
    projectTrust = parsedUser.projectTrust;
  } catch { /* missing or unreadable user config */ }

  if (cwd && projectTrust.size > 0) {
    const startDir = path.resolve(cwd);
    const chain: string[] = [];
    let cur = startDir;
    let foundGit = false;
    for (let depth = 0; depth < 16; depth++) {
      chain.push(cur);
      try {
        if (fs.existsSync(path.join(cur, '.git'))) { foundGit = true; break; }
      } catch { /* ignore */ }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    const projectDirs = foundGit ? chain.reverse() : [startDir];
    for (const dir of projectDirs) {
      if (!isCodexDirTrusted(dir, projectTrust)) continue;
      const cfgPath = path.join(dir, '.codex', 'config.toml');
      const key = norm(cfgPath);
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        docs.push(fs.readFileSync(cfgPath, 'utf8'));
      } catch { /* missing or unreadable project config */ }
    }
  }

  return evaluateCodexShellEnvPolicy(docs);
}

export type LaunchCliMeta = Pick<CliToolInfo, 'path' | 'command' | 'normalArgs' | 'fullAccessArgs' | 'promptArg'>;

const CLAUDE_VALID_EFFORTS = new Set<ReasoningEffort>(['low', 'medium', 'high', 'xhigh', 'max']);
const AGY_VALID_EFFORTS = new Set<ReasoningEffort>(['low', 'medium', 'high', 'xhigh', 'max']);
const PI_VALID_EFFORTS = new Set<ReasoningEffort>(['none', 'low', 'medium', 'high', 'xhigh', 'max']);

export function isValidEffortForAgent(agent: AgentKind, effort: unknown): effort is ReasoningEffort {
  if (!isValidReasoningEffort(effort) || effort === '') return false;
  if (agent === 'claude') return CLAUDE_VALID_EFFORTS.has(effort);
  if (agent === 'agy') return AGY_VALID_EFFORTS.has(effort);
  if (agent === 'pi') return PI_VALID_EFFORTS.has(effort);
  return true;
}

function toPiThinkingLevel(effort: ReasoningEffort): string {
  return effort === 'none' ? 'off' : effort;
}

// resume: native session id of a saved conversation to reopen (resume commands verified in M0); the prompt is ignored then.
export function buildLaunch(opts: {
  agent: AgentKind;
  sessionId: string;
  prompt: string;
  stateDir: string;
  resume?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  collabDir?: string;
  extraDirs?: string[]; // additional workspace directories granted via --add-dir (e.g. room dir)
  instructionsDir?: string; // custom directory for agy per-role AGENTS.md (avoids overwriting shared agy-instructions)
  instructions?: string; // standing instructions for the session (the fake agent ignores them)
  readOnly?: boolean; // true = enforce CLI-native read-only mode where supported (claude plan+disallowedTools, codex -s read-only)
  readOnlyGuard?: boolean; // with readOnly: delegated reviewers/advisors, held to hooks/readonly-policy.mjs in claude and agy
  permissionMode?: PermissionMode; // default 'full'; 'normal' omits skip-permission flags
  peerAuthFile?: string; // session-scoped ephemeral peer auth file path (non-secret pointer for Codex shell_environment_policy)
  logFile?: string; // per-session `--log-file` path for agy (isolates concurrent startup/experiment logs)
  cliMeta?: LaunchCliMeta; // resolved executable & args for generic/custom CLIs (or fallback path for built-ins)
}): Launch {
  const { agent, sessionId, stateDir, resume, model, reasoningEffort, collabDir, extraDirs, instructionsDir, readOnly, peerAuthFile, logFile, cliMeta } = opts;
  const instructions = opts.instructions !== undefined ? stripUnsafeControlChars(opts.instructions) : undefined;
  const fullAccess = opts.permissionMode !== 'normal' && !readOnly;
  const guarded = Boolean(readOnly && opts.readOnlyGuard);
  const prompt = resume ? '' : preparePrompt(opts.prompt, sessionId, stateDir);
  const dirs = (extraDirs ?? []).filter(Boolean);
  switch (agent) {
    case 'claude': {
      const native = resume ?? crypto.randomUUID();
      const args = [resume ? '--resume' : '--session-id', native];
      // --add-dir and --disallowedTools take every word up to the next flag, so they go before --settings:
      // right before the prompt they would swallow it.
      for (const d of dirs) {
        fs.mkdirSync(d, { recursive: true });
        args.push('--add-dir', d);
      }
      if (guarded) args.push('--disallowedTools', 'Edit', 'Write', 'NotebookEdit', 'ExitPlanMode');
      else if (readOnly) args.push('--disallowedTools', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash', 'ExitPlanMode');
      args.push('--settings', path.join(stateDir, guarded ? 'claude-readonly-hooks.json' : 'claude-hooks.json').replaceAll('\\', '/'));
      if (guarded) {
        // The guard approves read-only calls (git included); dontAsk denies the rest instead of waiting for an answer.
        // Not plan mode: there a hook cannot approve shell commands.
        args.push('--permission-mode', 'dontAsk');
      } else if (readOnly) {
        args.push('--permission-mode', 'plan');
      } else if (fullAccess) {
        args.push(FULL_ACCESS.claude);
      }
      if (model && isValidModelForAgent('claude', model)) args.push('--model', model);
      if (reasoningEffort && isValidReasoningEffort(reasoningEffort) && CLAUDE_VALID_EFFORTS.has(reasoningEffort)) {
        args.push('--effort', reasoningEffort);
      }
      const resolved = cliMeta?.path ?? resolveClaude() ?? 'claude';
      if (instructions) {
        const candidate = [...args, '--append-system-prompt', instructions, ...(prompt ? [prompt] : [])];
        if (estimateWindowsCmdLineChars(resolved, candidate) <= MAX_WIN_CMDLINE_CHARS) {
          args.push('--append-system-prompt', instructions);
        } else {
          console.warn('[agents] Claude 完整命令行预计超过 Windows CreateProcess 上限，跳过 --append-system-prompt 注入');
        }
      }
      if (prompt) args.push(prompt);
      const safe = buildSafeProcessLaunch(resolved, args);
      return typeof safe.args === 'string'
        ? { file: safe.file, args: [], verbatimArgs: safe.args, nativeSessionId: native }
        : { file: safe.file, args: safe.args, nativeSessionId: native };
    }
    case 'codex': {
      const codexArgs: string[] = [];
      if (resume) codexArgs.push('resume', resume);
      // Byte-identical to spikes/probe.mjs: Codex stores trust hashes of these strings.
      for (const ev of CODEX_EVENTS) codexArgs.push('-c', `hooks.${ev}=[{hooks=[{type="command",command='${hookCmd('codex', ev)}',timeout=5}]}]`);
      const devInstrInsertAt = codexArgs.length;
      codexArgs.push('-c', 'check_for_update_on_startup=false');
      if (peerAuthFile) {
        // Inject ONLY a non-secret session auth file pointer via dotted key so Codex merges into any existing
        // [shell_environment_policy.set] without widening inherit="core" or leaking real tokens into argv.
        codexArgs.push('-c', `shell_environment_policy.set.WORKBENCH_PEER_AUTH_FILE=${JSON.stringify(peerAuthFile)}`);
      }
      if (readOnly) {
        codexArgs.push('-s', 'read-only', '-a', 'never');
      } else if (fullAccess) {
        codexArgs.push(FULL_ACCESS.codex);
      }
      if (model && isValidModelForAgent('codex', model)) codexArgs.push('-m', model);
      if (reasoningEffort && isValidReasoningEffort(reasoningEffort)) {
        codexArgs.push('-c', `model_reasoning_effort=${JSON.stringify(reasoningEffort)}`);
      }
      for (const d of dirs) {
        fs.mkdirSync(d, { recursive: true });
        codexArgs.push('--add-dir', d);
      }
      if (prompt) codexArgs.push(prompt);
      const { file, prefix } = cliMeta?.path ? codexLaunchFor(cliMeta.path) : codexLaunch();
      if (process.platform === 'win32' && prefix.length === 0 && (file.toLowerCase().endsWith('.cmd') || file.toLowerCase().endsWith('.bat'))) {
        throw new Error(`Codex 启动路径 ${file} 是无法直接解包的批处理脚本，请使用标准 npm 安装或原生 codex.exe`);
      }
      // Merge with user-defined developer_instructions when safely parseable; enforce FULL Windows argv budget (including hooks + prompt).
      if (instructions) {
        const userDev = readCodexUserDeveloperInstructions();
        if (userDev.status === 'none' || userDev.status === 'ok') {
          const merged = userDev.status === 'ok' && userDev.value.trim()
            ? `${userDev.value.trimEnd()}\n\n${instructions}`
            : instructions;
          const configKey = userDev.status === 'ok' ? userDev.configKey : 'developer_instructions';
          const candidatePair = ['-c', `${configKey}=${JSON.stringify(merged)}`];
          if (estimateWindowsCmdLineChars(file, [...prefix, ...codexArgs, ...candidatePair]) <= MAX_WIN_CMDLINE_CHARS) {
            codexArgs.splice(devInstrInsertAt, 0, ...candidatePair);
          } else {
            console.warn('[agents] Codex 完整命令行（含 hooks 与 prompt）预计超过 Windows CreateProcess 上限，已降级跳过 developer_instructions 注入');
          }
        } else {
          console.warn(`[agents] ${userDev.reason}`);
        }
      }
      return { file, args: [...prefix, ...codexArgs], nativeSessionId: resume ?? null };
    }
    case 'agy': {
      const args = resume ? ['--conversation', resume] : [];
      args.push('--settings', path.join(stateDir, guarded ? 'agy-readonly-settings.json' : 'agy-settings.json').replaceAll('\\', '/'), '--add-dir', path.join(stateDir, 'agy-hooks'));
      if (guarded) args.push('--add-dir', path.join(stateDir, AGY_READONLY_DIR));
      if (collabDir) {
        fs.mkdirSync(collabDir, { recursive: true });
        args.push('--add-dir', collabDir);
      }
      for (const d of dirs) {
        fs.mkdirSync(d, { recursive: true });
        args.push('--add-dir', d);
      }
      // agy has no system-prompt flag. It reads AGENTS.md of every workspace folder as an always-on rule, and a folder
      // added with --add-dir is a workspace folder, so the instructions go into an immutable content-hashed folder
      // (<stateDir>/agy-instructions/<sha8>/AGENTS.md) unless an explicit per-role instructionsDir is provided.
      // Same content reuses the same hash dir; different projects/sessions never overwrite each other.
      if (instructions) {
        const content = `${instructions}\n`;
        const dir = instructionsDir ?? path.join(
          stateDir,
          'agy-instructions',
          crypto.createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 8),
        );
        fs.mkdirSync(dir, { recursive: true });
        writeFileAtomicallyIfChanged(path.join(dir, 'AGENTS.md'), content);
        args.push('--add-dir', dir);
      }
      if (fullAccess) args.push(FULL_ACCESS.agy);
      if (logFile) {
        fs.mkdirSync(path.dirname(logFile), { recursive: true });
        args.push('--log-file', logFile);
      }
      if (model && isValidAgyModel(model)) args.push('--model', model);
      if (reasoningEffort && isValidReasoningEffort(reasoningEffort) && AGY_VALID_EFFORTS.has(reasoningEffort)) {
        args.push('--effort', reasoningEffort);
      }
      if (prompt) args.push('-i', prompt);
      const resolved = cliMeta?.path ?? resolveAgy() ?? 'agy';
      const safe = buildSafeProcessLaunch(resolved, args);
      return typeof safe.args === 'string'
        ? { file: safe.file, args: [], verbatimArgs: safe.args, nativeSessionId: resume ?? null }
        : { file: safe.file, args: safe.args, nativeSessionId: resume ?? null };
    }
    case 'pi': {
      const args: string[] = [];
      if (resume) {
        args.push('--session', resume);
      }
      // Run Pi in regular (main-screen) TUI mode so xterm.js keeps native scrollback/wheel scrolling,
      // copy-on-select, and live stream preview; Pi's default fullscreen mode enters ?1049h and writes
      // ?1000h/?1006h before stdin.setRawMode(true), which Windows ConPTY drops (breaking wheel scroll).
      args.push('--tui-mode', 'regular');
      const extPath = path.join(stateDir, 'bin', 'pi-extension.mjs');
      const fallbackExt = path.join(ROOT, 'hooks', 'pi-extension.mjs');
      args.push('-e', fs.existsSync(extPath) ? extPath : fallbackExt);
      if (readOnly) {
        args.push('--tools', 'read,grep,find,ls', '--no-approve');
      } else if (fullAccess) {
        args.push(FULL_ACCESS.pi);
      }
      if (model && isValidModelForAgent('pi', model)) args.push('--model', model);
      if (reasoningEffort && isValidReasoningEffort(reasoningEffort) && PI_VALID_EFFORTS.has(reasoningEffort)) {
        args.push('--thinking', toPiThinkingLevel(reasoningEffort));
      }
      if (instructions) {
        const dir = instructionsDir ?? path.join(stateDir, 'pi-instructions');
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `${sessionId}.md`);
        fs.writeFileSync(file, `${instructions}\n`, 'utf8');
        args.push('--append-system-prompt', file);
      }
      if (prompt) args.push('--', prompt);
      const resolved = cliMeta?.path ?? resolvePi() ?? 'pi';
      const safe = buildSafeProcessLaunch(resolved, args);
      return typeof safe.args === 'string'
        ? { file: safe.file, args: [], verbatimArgs: safe.args, nativeSessionId: resume ?? null }
        : { file: safe.file, args: safe.args, nativeSessionId: resume ?? null };
    }
    case 'fake': {
      const args = [FAKE_AGENT];
      if (resume) args.push('--resume', resume);
      if (prompt) args.push(prompt);
      return { file: process.execPath, args, nativeSessionId: resume ?? null };
    }
    default: {
      if (guarded) throw new Error(`${agent} 没有只读模式，不能用于只读评审或方案任务`);
      const target = cliMeta?.path ?? cliMeta?.command ?? agent;
      const modeArgs = fullAccess ? (cliMeta?.fullAccessArgs ?? []) : (cliMeta?.normalArgs ?? []);
      const args = [...modeArgs];
      const batch = isCmdBatchPath(target);
      if (prompt && !batch && (cliMeta?.promptArg ?? 'positional') === 'positional') {
        args.push(prompt);
      }
      const safe = buildSafeProcessLaunch(target, args);
      return typeof safe.args === 'string'
        ? { file: safe.file, args: [], verbatimArgs: safe.args, nativeSessionId: null }
        : { file: safe.file, args: safe.args, nativeSessionId: null };
    }
  }
}

export interface GeneratorLaunch {
  file: string;
  args: string[];
  stdin: string | null;
  outFile: string | null;
}

// Headless one-shot call that writes a handoff card from a prompt. The result comes from stdout, or from outFile when set.
// No --bare for claude (it skips the OAuth login) and no -m for codex (the user's codex has its own provider and model).
// Headless agy (-p) is intentionally disabled (returns null): automated non-interactive Antigravity CLI calls violate
// account policy and spawn extra language-server sidecars.
export function buildGenerator(agent: AgentKind, prompt: string, outFile: string): GeneratorLaunch | null {
  switch (agent) {
    case 'claude': {
      const baseArgs = ['-p', '--model', 'haiku', '--tools', '', '--no-session-persistence'];
      const resolved = resolveClaude() ?? 'claude';
      const safe = buildSafeProcessLaunch(resolved, baseArgs);
      if (typeof safe.args === 'string') return null;
      return { file: safe.file, args: safe.args, stdin: prompt, outFile: null };
    }
    case 'codex': {
      const { file, prefix } = codexLaunch();
      if (process.platform === 'win32' && prefix.length === 0 && (file.toLowerCase().endsWith('.cmd') || file.toLowerCase().endsWith('.bat'))) {
        return null;
      }
      return {
        file,
        args: [...prefix, 'exec', '--ephemeral', '--skip-git-repo-check', '-s', 'read-only', '-c', 'model_reasoning_effort="low"', '-o', outFile, '-'],
        stdin: prompt, outFile,
      };
    }
    case 'agy':
      return null;
    case 'pi': {
      const baseArgs = [
        '-p', '--no-session', '--no-tools', '--no-extensions', '--no-skills',
        '--no-prompt-templates', '--no-context-files', '--no-mcp', '--thinking', 'off',
      ];
      const resolved = resolvePi() ?? 'pi';
      const safe = buildSafeProcessLaunch(resolved, baseArgs);
      if (typeof safe.args === 'string') return null;
      return { file: safe.file, args: safe.args, stdin: prompt, outFile: null };
    }
    case 'fake':
      return { file: process.execPath, args: [path.join(ROOT, 'test', 'fixtures', 'fake-handoff.mjs')], stdin: prompt, outFile: null };
    default:
      return null;
  }
}
