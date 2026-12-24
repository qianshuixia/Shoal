import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { pipeline, Readable } from 'node:stream';
import { pipeline as pipelineAsync } from 'node:stream/promises';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import type {
  AgentKind, ArchiveStoppedResult, Card, CheckpointBody, CheckpointResult, ClientMsg, CompactRoomBody, CreateProjectBody, CreateRoleBody, CreateRoomBody, CreateTaskBody, DirListing, FeedbackBody, FeedbackResult, ForwardBody, ForwardResult, HookBody, InteractiveKey, PeerDelegateBody, PeerDelegationActionBody, PeerQuotaAgent, PeerQuotaResult, PeerQuotaWindow, PeerSendBody, PermissionMode, Project,
  GitInfo, QuotaInfo, RelayResult, RelayTaskBody, RenameTaskBody, ResumeInterruptedResult, ResumeResult, ResumeTaskBody, SendRoomMessageBody, ServerMsg, SessionContext, SessionInfo, SetAuditActionBody, Settings, SlashExecuteBody, SlashExecuteResult, Snapshot, SwitchAgentBody, SwitchResult, Task, TaskDelegation, TaskPhase, TriggerRoomRoleBody, UpdateProjectBody, UpdateRoleBody, UpdateRoomBody,
} from '../shared/protocol.ts';
import { DEFAULT_DELEGATION_RULES, DELEGATION_RULES_MAX, canResume, composeSessionInstructions, delegationState, feedbackPrompt, forwardText, isDeepAgent, isSingleLineSlashCommand, isSystemPromptText, isValidAgyModel, isValidModelForAgent, isValidReasoningEffort, rawPreviewOf, stripUnsafeControlChars, usageTotal } from '../shared/protocol.ts';
import { extractHookTurnError } from '../shared/turnError.ts';
import { createActivityTracker } from './activity.ts';
import { readPrompt } from './prompt.ts';
import { createStreamWatcher } from './stream.ts';
import { clipboardFiles, clipboardImagePng, writeClipboardFiles } from './clipboard.ts';
import { autoArchiveInactiveMs, autoArchiveMs, staleTasks } from './autoarchive.ts';
import { capBody, lastReply } from './cards.ts';
import { agyConversationState, agyLogsDir, agyResumeId, agyTranscriptFile, claudeResumeId, piResumeId, ROOT } from './agents.ts';
import {
  buildCliTools, delegatableAgentsFrom, effectivePermissionMode, enabledAgentsFrom, getCachedCliScan, getCliTool,
  resolveCustomCodexHomes, scanCliTools, validateCliPrefsPatch, validateCustomClis,
} from './cliRegistry.ts';
import { CollabError, createCollabManager } from './collab.ts';
import { buildDeterministicCheckpointCard, fallbackCard, generateCard, generatorPrompt, handoffPrompt, relayPrompt, runHeadless } from './handoff.ts';
import type { HandoffInput } from './handoff.ts';
import {
  createQuotaStore, detectLimit, mergeAgyImageQuotaWindow, parseAgyQuota, parseClaudeRateLimits,
  parsePiProviderRateLimits, parseStatusLineContext, readCodexQuotaInfo, readLatestAgyImageQuotaCooldown,
  readLatestCodexQuotaFromDiskWithMeta,
} from './quota.ts';
import { openLocalMedia } from './localMedia.ts';
import { findEditor, OpenError, openAction, resolveOpenTarget, runOpen } from './open.ts';
import { sendRawPreview } from './raw-stream.ts';
import { readTranscript } from './transcript.ts';
import type { DeliveryCallbackContext, EnqueueOptions, SessionManager } from './sessions.ts';
import { pickColor } from './store.ts';
import type { Store } from './store.ts';
import type { Usage } from './usage.ts';
import type { MachineUsage } from './machineUsage.ts';
import { normalizeTimeZone } from './machineUsageEngine.ts';
import { createUsageDetailAnalyzer } from './usageDetail.ts';
import { createUsageAudit } from './usageAudit.ts';
import { titleFromPrompt, titleFromReply, titlePrompt, promptPreview } from './titles.ts';
import { gitInfo } from './git.ts';
import {
  WorkspaceError, createFsEntry, deleteFsEntry, discardFile, invalidateProjectGitCache, listAllFiles, listChanges, refreshIgnoredIndex, searchIgnoredFiles, listTree, pasteFsEntries, readDiff, readFileEntry, renameFsEntry, openRawPreview, resolveProjectPath, writeFileEntry,
} from './workspace.ts';
import { createMobileController } from './mobile.ts';
import { AgyOptimizeError, applyAgyOptimization, getAgyOptimizeStatus } from './agyOptimize.ts';
import { PiOptimizeError, applyPiOptimize, getPiOptimizeStatus } from './piOptimize.ts';
import { discoverCliModels } from './cliModels.ts';
import { getSlashCommands } from './slashCommands.ts';
import { createRoomManager, RoomError } from './rooms.ts';
import { createTaskSearcher } from './taskSearch.ts';
import { createCockpitController, type CockpitController } from './cockpit.ts';

const MAX_BODY = 1024 * 1024;
const MAX_FILE_BODY = 5 * 1024 * 1024;
const DIST = path.join(ROOT, 'web', 'dist');
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.map': 'application/json', '.txt': 'text/plain; charset=utf-8',
};

function buildStaticHeaders(frameOrigins: readonly string[] = []): Record<string, string> {
  const frameSrc = frameOrigins.length > 0 ? `frame-src 'self' ${frameOrigins.join(' ')}` : "frame-src 'self'";
  return {
    'Content-Security-Policy': [
      "default-src 'self'",
      process.env.WORKBENCH_DEV === '1' ? "script-src 'self' 'unsafe-inline' 'unsafe-eval'" : "script-src 'self'",
      "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:", "font-src 'self' data:",
      "connect-src 'self' ws://127.0.0.1:* ws://localhost:*" + (process.env.WORKBENCH_DEV === '1' ? ' http://127.0.0.1:* http://localhost:*' : ''),
      frameSrc,
      "worker-src 'self' blob:", "media-src 'self' blob:", "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'",
    ].join('; '),
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
  };
}

class HttpError extends Error {
  status: number;
  code?: string;
  extra?: Record<string, unknown>;
  constructor(status: number, message: string, code?: string, extra?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

function safeDecode(value: string, message = '路径参数编码无效'): string {
  try { return decodeURIComponent(value); } catch { throw new HttpError(400, message); }
}

export interface AppConfig {
  port: number;
  mobilePort?: number;
  token: string;
  store: Store;
  sessions: SessionManager;
  stateDir: string; // handoff generators write their output files here
  siblingCoalesceMs?: number; // optional override for delegation sibling-coalescing grace window (tests)
  usage: Usage;
  machineUsage?: MachineUsage;
  onShutdown?: () => void; // POST /api/shutdown: the desktop shell quitting, same as Ctrl+C on the server
  codexDiskQuota?: boolean; // override disk rollout scan gate in tests (default: enabled outside VITEST / WORKBENCH_FAKE_AGENT)
  agyLogQuota?: boolean; // override Antigravity CLI log cooldown scan gate in tests (default: enabled outside VITEST / WORKBENCH_FAKE_AGENT)
}

function readBody(req: http.IncomingMessage, max = MAX_BODY): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > max) {
        reject(new HttpError(413, '请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const MAX_ATTACHMENT = 20 * 1024 * 1024;
const MAX_FILE_ATTACHMENT = 100 * 1024 * 1024;
const IMAGE_EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const ALLOWED_FILE_EXTS = new Set([
  // Documents & Markdown
  'md', 'markdown', 'mdx', 'txt', 'pdf', 'doc', 'docx', 'rtf', 'csv', 'tsv', 'xls', 'xlsx', 'ppt', 'pptx', 'epub', 'log',
  // Images
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico', 'avif', 'heic', 'tif', 'tiff',
  // Video
  'mp4', 'mov', 'webm', 'mkv', 'avi', 'm4v', 'ogv', 'wmv', 'flv',
  // Audio
  'mp3', 'wav', 'm4a', 'ogg', 'flac', 'aac', 'opus', 'wma',
  // Code, Config & Data
  'json', 'jsonl', 'yaml', 'yml', 'toml', 'xml', 'html', 'htm', 'css', 'scss', 'less',
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'py', 'go', 'rs', 'java', 'kt', 'c', 'h', 'cpp', 'hpp', 'cs', 'rb', 'php',
  'sh', 'bash', 'zsh', 'ps1', 'sql', 'graphql', 'proto', 'ini', 'conf', 'env', 'diff', 'patch',
  // Archives
  'zip', 'tar', 'gz', 'tgz', '7z', 'rar', 'bz2', 'xz',
]);
const IMAGE_ATTACHMENT_RE = /^\d+-[0-9a-f]{8}\.(png|jpg|gif|webp)$/i;
const GENERAL_ATTACHMENT_RE = /^\d+-[0-9a-f]{8}(?:-[^\\/:*?"<>|\x00-\x1f]{1,64})?\.[a-z0-9]{1,12}$/i;

const ATTACHMENT_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const ATTACHMENT_BUDGET = 512 * 1024 * 1024;
const ATTACHMENT_GC_INTERVAL_MS = 60 * 60_000;
const ATTACHMENT_UPLOAD_GRACE_MS = 60 * 60_000;
const FEEDBACK_REPLAY_MS = 5 * 60_000;
const FEEDBACK_REPLAY_LIMIT = 512;

async function streamToTempAttachment(req: http.IncomingMessage, maxBytes: number, label: string, target: string, imageExt?: string): Promise<number> {
  const temp = `${target}.tmp`;
  const limitError = () => new HttpError(413, `${label}过大（上限 ${Math.round(maxBytes / (1024 * 1024))} MB）`);
  let size = 0;
  const header = Buffer.alloc(12);
  async function* chunks() {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      if (imageExt && size < header.length) chunk.copy(header, size, 0, header.length - size);
      size += chunk.length;
      if (size > maxBytes) throw limitError();
      yield chunk;
    }
  }
  try {
    if (Number(req.headers['content-length']) > maxBytes) throw limitError();
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await pipelineAsync(Readable.from(chunks(), { objectMode: false }), fs.createWriteStream(temp, { flags: 'wx' }));
    if (!size) throw new HttpError(400, `${label}内容为空`);
    if (imageExt && !validImageHeader(imageExt, header.subarray(0, size))) throw new HttpError(415, '图片文件头与格式不符');
    await fs.promises.rename(temp, target);
    return size;
  } catch (err) {
    req.resume();
    await fs.promises.rm(temp, { force: true });
    throw err;
  }
}

function validImageHeader(ext: string, header: Buffer): boolean {
  if (ext === 'png') return header.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
  if (ext === 'jpg') return header.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'));
  if (ext === 'gif') return ['GIF87a', 'GIF89a'].includes(header.toString('ascii', 0, 6));
  return header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WEBP';
}

export async function pruneAttachments(stateDir: string, getReferences: () => Set<string>): Promise<void> {
  const dir = path.join(stateDir, 'attachments');
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  const files: Array<{ name: string; size: number; mtime: number }> = [];
  for (const entry of entries) {
    const name = entry.name.endsWith('.tmp') ? entry.name.slice(0, -4) : entry.name;
    if (!entry.isFile() || !GENERAL_ATTACHMENT_RE.test(name) || !ALLOWED_FILE_EXTS.has(path.extname(name).slice(1).toLowerCase())) continue;
    try {
      const stat = await fs.promises.lstat(path.join(dir, entry.name));
      if (stat.isFile()) files.push({ name: entry.name, size: stat.size, mtime: stat.mtimeMs });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
  let total = files.reduce((sum, file) => sum + file.size, 0);
  const now = Date.now();
  const referenced = getReferences();
  for (const file of files.sort((a, b) => a.mtime - b.mtime)) {
    const age = now - file.mtime;
    if (referenced.has(file.name) || age < ATTACHMENT_UPLOAD_GRACE_MS) continue;
    if (age <= ATTACHMENT_MAX_AGE_MS && (total <= ATTACHMENT_BUDGET || file.name.endsWith('.tmp'))) continue;
    // Re-check live references and unlink synchronously in the same event-loop turn so no concurrent HTTP send can reference a file being deleted
    if (getReferences().has(file.name)) continue;
    try { fs.rmSync(path.join(dir, file.name), { force: true }); } catch { /* ignore */ }
    total -= file.size;
  }
}

const parseJson =(raw: string): Record<string, unknown> => {
  try {
    const v = JSON.parse(raw);
    if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  } catch { /* fall through */ }
  throw new HttpError(400, '请求体不是有效的 JSON 对象');
};

export function createApp(cfg: AppConfig) {
  const { store, sessions } = cfg;
  const allowed = new Set([`http://127.0.0.1:${cfg.port}`, `http://localhost:${cfg.port}`]);
  if (process.env.WORKBENCH_DEV === '1') for (const o of ['http://127.0.0.1:5173', 'http://localhost:5173']) allowed.add(o);

  // Git state per project: derived, memory only. Polled while a client is watching.
  const gitMap = new Map<string, GitInfo | null>();
  const gitBusy = new Set<string>();
  const sameGit = (a: GitInfo | null | undefined, b: GitInfo | null) => a !== undefined && JSON.stringify(a) === JSON.stringify(b);
  // Single source of truth for broadcasted GitInfo (including +/- tracked totals via readGitInfo's cached snapshot),
  // avoiding submodule/truncation divergence between polling and GET /changes while preserving listChanges().git.
  async function syncGitFromChanges(projectId: string, projectPath: string, changesGit: GitInfo | null): Promise<void> {
    const nextGit = changesGit ? ((await gitInfo(projectPath)) ?? changesGit) : null;
    if (!store.getProject(projectId)) return;
    if ((nextGit !== null || !gitMap.has(projectId)) && !sameGit(gitMap.get(projectId), nextGit)) {
      gitMap.set(projectId, nextGit);
      broadcast({ t: 'git', projectId, git: nextGit });
    }
  }
  async function refreshGit(projectId: string): Promise<void> {
    if (gitBusy.has(projectId)) return; // never overlap runs for one project
    const project = store.getProject(projectId);
    if (!project) return;
    gitBusy.add(projectId);
    try {
      const info = await gitInfo(project.path);
      if (!store.getProject(projectId)) return; // removed meanwhile
      if (sameGit(gitMap.get(projectId), info)) return;
      gitMap.set(projectId, info);
      broadcast({ t: 'git', projectId, git: info });
    } finally {
      gitBusy.delete(projectId);
    }
  }
  let gitSweepRunning = false;
  async function refreshAllGit(): Promise<void> {
    if (gitSweepRunning) return;
    gitSweepRunning = true;
    try {
      for (const p of store.projects()) await refreshGit(p.id); // one at a time: git status on big repos is not free
    } finally {
      gitSweepRunning = false;
    }
  }

  // Subscription quota per agent kind: kept in <stateDir>/quota.json, broadcast when the windows change.
  const quota = createQuotaStore(path.join(cfg.stateDir, 'quota.json'));
  const usageDetail = createUsageDetailAnalyzer(cfg.usage);
  const usageAudit = createUsageAudit({ stateDir: cfg.stateDir, usage: cfg.usage, usageDetail });
  // Live prompt context occupancy per session: merged from statusLine payloads (Claude/Agy) and usage transcript scans.
  const statusLineContexts = new Map<string, SessionContext>();
  const lastBroadcastContexts = new Map<string, string>();

  function currentContexts(): Record<string, SessionContext> {
    const out: Record<string, SessionContext> = { ...cfg.usage.contexts() };
    const liveIds = new Set(sessions.list().map(s => s.id));
    for (const [sid, ctx] of statusLineContexts) {
      if (!liveIds.has(sid)) {
        statusLineContexts.delete(sid);
        continue;
      }
      const existing = out[sid];
      if (!existing || ctx.updatedAt >= existing.updatedAt) {
        out[sid] = { ...existing, ...ctx, turns: ctx.turns ?? existing?.turns };
      }
    }
    return out;
  }

  function broadcastContextUpdates() {
    if (!clients.size) return;
    const merged = currentContexts();
    for (const [sid, ctx] of Object.entries(merged)) {
      const json = JSON.stringify(ctx);
      if (lastBroadcastContexts.get(sid) !== json) {
        lastBroadcastContexts.set(sid, json);
        broadcast({ t: 'context', sessionId: sid, context: ctx });
      }
    }
    for (const sid of [...lastBroadcastContexts.keys()]) {
      if (!merged[sid]) {
        lastBroadcastContexts.delete(sid);
        broadcast({ t: 'context', sessionId: sid, context: null });
      }
    }
  }

  const allowCodexDiskQuota = () => cfg.codexDiskQuota ?? (!process.env.VITEST && process.env.WORKBENCH_FAKE_AGENT !== '1');
  const allowAgyLogQuota = () => cfg.agyLogQuota ?? (!process.env.VITEST && process.env.WORKBENCH_FAKE_AGENT !== '1');

  function hasLiveCustomCodexSession(): boolean {
    const nonDeepLive = sessions.list().filter(s => s.status !== 'exited' && !isDeepAgent(s.agent));
    if (!nonDeepLive.length) return false;
    const tools = currentCliTools();
    return nonDeepLive.some(s => tools.some(t => t.id === s.agent && t.source === 'custom' && t.quotaAgent === 'codex'));
  }

  function isCustomCodexAgent(agent: AgentKind): boolean {
    if (isDeepAgent(agent)) return false;
    return currentCliTools().some(t => t.id === agent && t.source === 'custom' && t.quotaAgent === 'codex');
  }

  const customQuotaHomeByKey = new Map<string, string>();
  const normDirKey = (dir: string) => {
    const resolved = path.resolve(dir.replace(/^\\\\\?\\/, '')).replace(/[\\/]+$/, '');
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const isFileInsideDir = (file: string, dir: string) => {
    const f = normDirKey(file);
    const d = normDirKey(dir);
    return f.startsWith(`${d}${path.sep}`);
  };

  function refreshCodexQuota(allowDiskFallback = false): QuotaInfo | null {
    const { hasDefaultCodex, customHomes } = resolveCustomCodexHomes(store.settings());
    const activeCustomHomes = new Map(customHomes.map(h => [h.id, normDirKey(h.codexHome)]));
    // Prune stale custom CLI buckets (deleted, disabled, switched back to shared CODEX_HOME, or re-targeted to a different CODEX_HOME).
    for (const k of Object.keys(quota.all())) {
      if (!isDeepAgent(k)) {
        const nextHome = activeCustomHomes.get(k);
        const prevHome = customQuotaHomeByKey.get(k);
        if (!nextHome || (prevHome !== undefined && prevHome !== nextHome)) {
          if (quota.delete(k)) broadcast({ t: 'quota', agent: k, quota: null });
        }
      }
    }
    for (const k of [...customQuotaHomeByKey.keys()]) {
      if (!activeCustomHomes.has(k)) customQuotaHomeByKey.delete(k);
    }

    const now = Date.now();
    const defaultSessionsDir = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions');
    let bestDefault: { quota: NonNullable<ReturnType<typeof readCodexQuotaInfo>>; mtimeMs: number } | null = null;
    if (hasDefaultCodex) {
      const codexSessions = sessions.list()
        .filter(s => s.agent === 'codex' && s.transcriptPath && isFileInsideDir(s.transcriptPath, defaultSessionsDir))
        .sort((a, b) => b.statusSince - a.statusSince);
      for (const s of codexSessions) {
        let mtimeMs: number;
        try {
          mtimeMs = fs.statSync(s.transcriptPath!).mtimeMs;
        } catch { continue; }
        if (bestDefault && mtimeMs + 60_000 < bestDefault.mtimeMs) continue;
        const parsed = readCodexQuotaInfo(s.transcriptPath!);
        if (parsed && parsed.windows.some(w => w.resetsAt > now)) {
          const effectiveTs = parsed.observedAt ?? mtimeMs;
          if (!bestDefault || effectiveTs > bestDefault.mtimeMs) {
            bestDefault = { quota: parsed, mtimeMs: effectiveTs };
          }
        }
      }
    }
    if (allowDiskFallback && allowCodexDiskQuota()) {
      if (hasDefaultCodex) {
        const disk = readLatestCodexQuotaFromDiskWithMeta();
        if (disk && (!bestDefault || disk.mtimeMs >= bestDefault.mtimeMs)) {
          bestDefault = disk;
        }
      }
      for (const { id, codexHome } of customHomes) {
        customQuotaHomeByKey.set(id, normDirKey(codexHome));
        const disk = readLatestCodexQuotaFromDiskWithMeta(codexHome);
        if (disk) {
          const info = quota.set(id, disk.quota.windows, Date.now(), { plan: disk.quota.plan, source: 'rollout' });
          if (info) broadcast({ t: 'quota', agent: id, quota: info });
        } else if (quota.delete(id)) {
          broadcast({ t: 'quota', agent: id, quota: null });
        }
      }
    }
    if (bestDefault) {
      const info = quota.set('codex', bestDefault.quota.windows, Date.now(), { plan: bestDefault.quota.plan, source: 'rollout' });
      if (info) broadcast({ t: 'quota', agent: 'codex', quota: info });
    }
    return quota.all().codex ?? null;
  }

  function refreshAgyImageQuota(now = Date.now()): QuotaInfo | null {
    if (!allowAgyLogQuota()) return quota.all().agy ?? null;
    const cooldown = readLatestAgyImageQuotaCooldown(undefined, now, [agyLogsDir(cfg.stateDir)]);
    const cur = quota.all().agy;
    if (!cur) {
      if (!cooldown) return null;
      const windows = mergeAgyImageQuotaWindow([], cooldown, undefined, now);
      const info = quota.set('agy', windows, cooldown.observedAt, { plan: 'Google', source: 'log' });
      if (info) broadcast({ t: 'quota', agent: 'agy', quota: info });
      return quota.all().agy ?? null;
    }
    const nextWindows = mergeAgyImageQuotaWindow(cur.windows, cooldown, cur.windows, now);
    if (!nextWindows.length) {
      if (quota.delete('agy')) broadcast({ t: 'quota', agent: 'agy', quota: null });
      return null;
    }
    const nextAt = cooldown ? Math.max(cur.at, cooldown.observedAt) : cur.at;
    const info = quota.set('agy', nextWindows, nextAt, { plan: cur.plan ?? 'Google', source: cur.source ?? 'log' });
    if (info) broadcast({ t: 'quota', agent: 'agy', quota: info });
    return quota.all().agy ?? null;
  }

  function observeQuota(body: HookBody): void {
    const session = sessions.list().find(s => s.id === body.sessionId);
    if (!session) return;
    let windows = null;
    let meta: { plan?: string; source?: QuotaInfo['source'] } | undefined;
    if (body.event === 'RateLimits') {
      const p = body.payload as Record<string, unknown> | null;
      if (session.agent === 'agy') {
        windows = parseAgyQuota(p?.quota, body.at);
        if (allowAgyLogQuota()) {
          const cooldown = readLatestAgyImageQuotaCooldown(undefined, body.at, [agyLogsDir(cfg.stateDir)]);
          windows = mergeAgyImageQuotaWindow(windows, cooldown, quota.all().agy?.windows, body.at);
        }
        meta = { plan: 'Google', source: 'statusline' };
      } else if (session.agent === 'claude' || session.agent === 'fake') {
        windows = p?.quota ? parseAgyQuota(p.quota, body.at) : parseClaudeRateLimits(p?.rate_limits);
        meta = { source: 'statusline' };
      } else if (session.agent === 'pi') {
        const piRl = parsePiProviderRateLimits(p, body.at);
        if (piRl && piRl.windows.length > 0) {
          const piMeta: { plan?: string; source?: QuotaInfo['source'] } = {
            ...(piRl.plan ? { plan: piRl.plan } : {}),
            source: 'statusline',
          };
          const updated = quota.set(piRl.targetAgent, piRl.windows, body.at, piMeta);
          if (updated) broadcast({ t: 'quota', agent: piRl.targetAgent, quota: updated });
        }
      }
      const ctx = parseStatusLineContext(session.agent, p, body.at);
      if (ctx) {
        statusLineContexts.set(session.id, ctx);
        broadcastContextUpdates();
      }
    } else if (body.event === 'Stop' && session.agent === 'codex' && session.transcriptPath) {
      const parsed = readCodexQuotaInfo(session.transcriptPath);
      if (parsed) {
        windows = parsed.windows;
        meta = { plan: parsed.plan, source: 'rollout' };
      }
    } else if (session.agent === 'agy' && (body.event === 'PostInvocation' || body.event === 'Stop')) {
      refreshAgyImageQuota(body.at);
      return;
    }
    const info = windows && quota.set(session.agent, windows, undefined, meta);
    if (info) broadcast({ t: 'quota', agent: session.agent, quota: info });
  }

  const currentCliTools = () => buildCliTools(store.settings());
  const currentAgents = () => enabledAgentsFrom(store.settings());
  const currentDelegatableAgents = () => delegatableAgentsFrom(store.settings());

  const snapshot = (): Snapshot => {
    const telemetry = cfg.usage.telemetry();
    lastTelemetryJson = JSON.stringify(telemetry);
    const context = currentContexts();
    lastBroadcastContexts.clear();
    for (const [sid, ctx] of Object.entries(context)) lastBroadcastContexts.set(sid, JSON.stringify(ctx));
    const settings = store.settings();
    const cliTools = buildCliTools(settings);
    return {
      projects: store.projects(), tasks: store.tasks(), sessions: sessions.list(), cards: store.cards(),
      roles: rooms.listRoles(), rooms: rooms.listRooms(),
      agents: enabledAgentsFrom(settings, cliTools), cliTools, settings,
      git: Object.fromEntries(gitMap), quota: quota.all(), telemetry, context, activity: activity.all(),
      ...(cockpit ? { cockpit: cockpit.snapshot() } : {}),
    };
  };

  let lastTelemetryJson = '';
  const hasConnectedClients = () => clients.size > 0 || (mobile?.clientCount() ?? 0) > 0;
  function refreshTelemetry(force = false) {
    if (!hasConnectedClients()) return;
    const telemetry = cfg.usage.telemetry(force);
    const next = JSON.stringify(telemetry);
    if (next !== lastTelemetryJson) {
      lastTelemetryJson = next;
      broadcast({ t: 'telemetry', telemetry });
    }
    broadcastContextUpdates();
  }

  const stripTransient = ({ cols: _c, rows: _r, hasTerminalDraft: _d, terminalDraftSeq: _ds, queued: _q, ...rest }: SessionInfo) => rest;
  const transientOnly = (saved: SessionInfo | undefined, next: SessionInfo) =>
    !!saved && JSON.stringify(stripTransient(saved)) === JSON.stringify(stripTransient(next));

  let mobile: ReturnType<typeof createMobileController> | null = null;
  let cockpit: CockpitController | null = null;
  const clients = new Set<WebSocket>();
  const broadcast = (m: ServerMsg) => {
    const raw = JSON.stringify(m);
    for (const c of clients) if (c.readyState === 1) c.send(raw);
    mobile?.onServerMsg(m);
    if (
      m.t === 'task' ||
      m.t === 'task-removed' ||
      m.t === 'session' ||
      m.t === 'project' ||
      m.t === 'project-removed' ||
      m.t === 'git'
    ) {
      cockpit?.notifyWorkbenchChanged();
    }
  };
  const streamWatcher = createStreamWatcher({
    getSession: id => sessions.list().find(s => s.id === id),
    getTask: id => store.getTask(id),
    getCards: () => store.cards(),
    getActivity: id => activity.get(id) ?? null,
    getPromptWait: id => sessions.promptWait(id),
    getPendingInputs: id => sessions.getPendingInputs(id),
  });
  const desktopPromptLocks = new Map<string, Promise<void>>();
  const taskSearcher = createTaskSearcher({ store, sessions, stateDir: cfg.stateDir });
  interface RelayBufferedDelivery {
    id: string;
    text: string;
    system: boolean;
    queuedAt: number;
    tag?: string;
    coalesceGroup?: string;
    shouldDeliver?: () => boolean;
    coalesceWaitMs?: (now: number, queuedAt: number) => number;
    onDelivered?: (ctx?: DeliveryCallbackContext) => void;
    onDeliveryFailed?: () => void;
  }
  const relayBuffers = new Map<string, RelayBufferedDelivery[]>();

  const activity = createActivityTracker({
    sessions: () => sessions.list(),
    onUpdate: (sessionId, act) => {
      broadcast({ t: 'activity', sessionId, activity: act });
      streamWatcher.onActivity(sessionId);
    },
  });
  for (const s of sessions.list()) if (s.status === 'working') activity.onSessionChange(s);

  const collab = createCollabManager({
    stateDir: cfg.stateDir,
    store,
    sessions,
    availableAgents: currentAgents,
    delegatableAgents: currentDelegatableAgents,
    createPeerTask: ({ projectId, agent, title, prompt, model, reasoningEffort, delegation, retitleFrom, permissionMode }) => {
      const created = createTask(
        { projectId, agent, title, prompt, ...(model !== undefined ? { model } : {}), ...(reasoningEffort !== undefined ? { reasoningEffort } : {}) },
        { delegation, permissionMode },
      );
      if (retitleFrom) aiRetitle(created.task.id, created.task.title, retitleFrom);
      return created;
    },
    getActivityModel: sid => activity.get(sid)?.model,
    getDelegationMetrics: (task, session) => {
      try {
        const snap = cfg.usage.taskSnapshot(task.id, null, null);
        const tot = usageTotal(snap.bucketTotal);
        if (tot <= 0) return undefined;
        const ctx = currentContexts()[session.id];
        const durationMs = session.startedAt ? Math.max(0, Date.now() - session.startedAt) : undefined;
        return {
          ...(durationMs ? { durationMs } : {}),
          totalTokens: tot,
          uncachedTokens: snap.bucketTotal.input,
          cacheWriteTokens: snap.bucketTotal.cacheWrite,
          ...(ctx?.usedTokens ? { peakContextTokens: ctx.usedTokens, contextWindowSize: ctx.contextWindowSize } : {}),
        };
      } catch {
        return undefined;
      }
    },
    ...(cfg.siblingCoalesceMs !== undefined ? { siblingCoalesceMs: cfg.siblingCoalesceMs } : {}),
    pruneDeliveries: (targetTaskId, match) => {
      let pruned = 0;
      const buf = relayBuffers.get(targetTaskId);
      if (buf && buf.length > 0) {
        for (let i = buf.length - 1; i >= 0; i--) {
          if (match(buf[i].tag)) {
            const [removed] = buf.splice(i, 1);
            removed.onDeliveryFailed?.();
            pruned++;
          }
        }
      }
      const target = store.getTask(targetTaskId);
      if (target?.sessionId) {
        pruned += sessions.pruneQueued(target.sessionId, item => item.system && match(item.tag));
      }
      return pruned;
    },
    closeDelegation,
    deliverToTask: ({ targetTask, project, text, system, tag, coalesceGroup, shouldDeliver, coalesceWaitMs, onDelivered, onDeliveryFailed, cardMeta }) => {
      const prev = targetTask.sessionId ? sessions.list().find(s => s.id === targetTask.sessionId) : undefined;
      const buf = relayBuffers.get(targetTask.id);
      if (buf && prev) {
        // Task is mid-relay: buffer by message ID so delegation callbacks are NEVER dropped into a dying queue.
        buf.push({ id: crypto.randomUUID(), text, system, queuedAt: Date.now(), tag, coalesceGroup, shouldDeliver, coalesceWaitMs, onDelivered, onDeliveryFailed });
        const card = addCard(targetTask, prev.id, 'forward', text, cardMeta);
        return { task: targetTask, session: prev, card };
      }
      const msg = '目标任务没有可续接的对话，无法投递协作消息';
      const { task: next, session } = pasteIntoTask(
        targetTask, project, prev, text, {},
        { phase: 'active', phaseSince: Date.now() },
        { noSession: msg, noConversation: msg },
        { system, tag, coalesceGroup, shouldDeliver, coalesceWaitMs, onDelivered, onDeliveryFailed },
      );
      const card = addCard(next, session.id, 'forward', text, cardMeta);
      return { task: next, session, card };
    },
  });

  const rooms = createRoomManager({
    stateDir: cfg.stateDir,
    store,
    sessions,
    availableAgents: currentAgents,
    broadcast,
    getContexts: currentContexts,
    getQuotas: () => quota.all(),
    getUsageDetail: taskId => usageDetail.getDetail(taskId, null, null),
    getStreamSnapshot: (task, session) => streamWatcher.snapshotFor(task, session),
    resolvePermissionMode: (agent, override) => override ?? effectivePermissionMode(agent, store.settings().cliPrefs),
    resolveCliMeta: agent => getCliTool(agent, store.settings()),
    refreshGit: projectId => { void refreshGit(projectId); },
    onBeforeDeleteTasks: () => { cfg.usage.scan(); },
    onCleanupSession: sid => {
      collab.clearSessionState(sid);
      activity.onRemove(sid);
      streamWatcher.onRemoveSession(sid);
    },
  });

  sessions.subscribe(m => {
    if (m.t === 'session') {
      // Skip rewriting state.json for volatile runtime-only fields (cols/rows, queued count, terminal draft seq).
      const saved = store.getSession(m.session.id);
      if (!transientOnly(saved, m.session)) store.saveSession(m.session);
      activity.onSessionChange(m.session);
      streamWatcher.onSessionChange(m.session);
      rooms.onSessionChange(m.session);
      broadcast(m);
      // Typing a follow-up in the terminal takes the task out of 待验收 / 已通过 / 已归档.
      const task = store.getTask(m.session.taskId);
      if (task && task.sessionId === m.session.id) {
        if (m.session.status === 'working' && task.phase !== 'active' && !(task.delegation && task.phase === 'archived')) setPhase(task, 'active');
        else if (saved?.status !== m.session.status) collab.syncProjectPeers(task.projectId);
        if (!task.roomId && saved?.status !== m.session.status && (saved?.status === 'working' || m.session.status === 'working')) {
          rooms.onExternalSessionChange(task.projectId);
        }
        if (task.delegation && m.session.blocked && m.session.status !== 'exited') collab.onChildBlocked(task, m.session);
        else if (task.delegation && ((saved?.status !== 'exited' && m.session.status === 'exited') || (saved?.blocked && !m.session.blocked))) {
          collab.onChildUnblocked(task);
        }
        if (task.delegation && saved?.status !== 'working' && m.session.status === 'working') {
          collab.onChildActive(task);
        }
        if (
          saved?.status !== 'exited'
          && m.session.status === 'exited'
          && task.delegation
          && task.phase !== 'archived'
          && delegationState(task, m.session) === 'failed'
        ) {
          collab.onChildFailed(task, m.session, { kind: 'exited' });
        }
      }
      if (saved?.status !== 'exited' && m.session.status === 'exited' && isCustomCodexAgent(m.session.agent)) {
        refreshCodexQuota(true);
      }
      return;
    }
    broadcast(m);
  });

  const send = (res: http.ServerResponse, status: number, body?: unknown) => {
    if (body === undefined) res.writeHead(status).end();
    else res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
  };

  function normalizeProjectName(raw: unknown): string {
    const cleaned = typeof raw === 'string'
      ? stripUnsafeControlChars(raw).replace(/[\r\n]+/g, ' ').trim()
      : '';
    if (!cleaned) throw new HttpError(400, '项目名称不能为空');
    if ([...cleaned].length > 80) throw new HttpError(400, '项目名称太长');
    return cleaned;
  }

  function createProject(b: Record<string, unknown>): Project {
    const body = b as Partial<CreateProjectBody>;
    const name = normalizeProjectName(body.name);
    if (typeof body.path !== 'string' || !body.path.trim()) throw new HttpError(400, '项目路径不能为空');
    const abs = path.resolve(body.path.trim());
    let ok = false;
    try { ok = fs.statSync(abs).isDirectory(); } catch { /* not found */ }
    if (!ok) throw new HttpError(400, `路径不是已存在的目录：${abs}`);
    const project: Project = { id: crypto.randomUUID(), name, path: abs, createdAt: Date.now() };
    store.addProject(project);
    collab.syncProjectPeers(project.id);
    broadcast({ t: 'project', project });
    void refreshGit(project.id);
    return project;
  }

  function updateProject(id: string, b: Record<string, unknown>): Project {
    const body = b as Partial<UpdateProjectBody>;
    const old = store.getProject(id);
    if (!old) throw new HttpError(404, '项目不存在');
    const hasName = body.name !== undefined;
    const hasPrivacy = body.privacyPublic !== undefined;
    if (!hasName && !hasPrivacy) throw new HttpError(400, '缺少要更新的项目字段');
    const nextName = hasName ? normalizeProjectName(body.name) : old.name;
    if (hasPrivacy && typeof body.privacyPublic !== 'boolean') {
      throw new HttpError(400, 'privacyPublic 必须为布尔值');
    }
    const nextPrivacyPublic = hasPrivacy ? body.privacyPublic : old.privacyPublic;
    const next: Project = {
      id: old.id,
      name: nextName,
      path: old.path,
      createdAt: old.createdAt,
      ...(nextPrivacyPublic ? { privacyPublic: true } : {}),
    };
    const nameChanged = next.name !== old.name;
    const privacyChanged = Boolean(next.privacyPublic) !== Boolean(old.privacyPublic);
    if (nameChanged || privacyChanged) {
      store.updateProject(next);
      if (nameChanged) {
        collab.syncProjectPeers(next.id);
        taskSearcher.notifyTaskChanged();
      }
      broadcast({ t: 'project', project: next });
    }
    return next;
  }

  function saveAttachment(ext: string, data: Buffer): { path: string; name: string } {
    const dir = path.join(cfg.stateDir, 'attachments');
    fs.mkdirSync(dir, { recursive: true });
    const name = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
    const file = path.join(dir, name);
    fs.writeFileSync(file, data);
    return { path: path.resolve(file), name };
  }

  function fileAttachmentName(base: string, ext: string): string {
    const stemRaw = base.slice(0, Math.max(0, base.length - ext.length - 1));
    const safeStem = stemRaw
      .replace(/[\\/:*?"<>|\x00-\x1f\s]+/g, '_')
      .replace(/\.{2,}/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 48);
    return safeStem
      ? `${Date.now()}-${crypto.randomBytes(4).toString('hex')}-${safeStem}.${ext}`
      : `${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
  }

  function attachmentReferences(): Set<string> {
    const cutoff = Date.now() - ATTACHMENT_MAX_AGE_MS;
    const live = new Set(sessions.list().filter(s => s.status !== 'exited').map(s => s.id));
    const tasks = store.tasks().filter(t => (t.phase !== 'archived' && t.sessionId && live.has(t.sessionId))
      || Math.max(t.lastActiveAt ?? 0, t.phaseSince, t.createdAt) >= cutoff);
    const taskIds = new Set(tasks.map(task => task.id));
    const refs = new Set<string>();
    const scan = (text: string) => {
      for (const match of text.matchAll(/\b\d+-[0-9a-f]{8}(?:-[^\\/:*?"<>|\x00-\x20]{1,48})?\.[a-z0-9]{1,12}\b/gi)) refs.add(match[0]);
    };
    for (const t of tasks) {
      scan(t.prompt);
      if (t.lastPrompt) scan(t.lastPrompt);
      if (t.sessionId) for (const item of sessions.getPendingInputs(t.sessionId)) scan(item.text);
    }
    for (const c of store.cards()) if (taskIds.has(c.taskId)) scan(c.body);
    for (const ref of rooms.getReferencedAttachments()) refs.add(ref);
    return refs;
  }

  function resolveAttachments(list: unknown, opts?: { allowGeneral?: boolean }): string[] {
    if (list === undefined) return [];
    if (!Array.isArray(list)) throw new HttpError(400, '附件列表无效');
    if (list.length > 32) throw new HttpError(400, '单次最多附带 32 个附件');
    const dir = path.resolve(cfg.stateDir, 'attachments');
    const pattern = opts?.allowGeneral ? GENERAL_ATTACHMENT_RE : IMAGE_ATTACHMENT_RE;
    const out: string[] = [];
    for (const raw of list) {
      if (typeof raw !== 'string') throw new HttpError(400, '附件文件名无效');
      const trimmed = raw.trim();
      const name = path.basename(trimmed);
      if (name !== trimmed || name.includes('..') || !pattern.test(name)) {
        throw new HttpError(400, '附件文件名无效');
      }
      const full = path.resolve(dir, name);
      if (!full.startsWith(dir + path.sep) || !fs.existsSync(full)) {
        throw new HttpError(400, '附件文件不存在');
      }
      out.push(/\s/.test(full) ? `"${full}"` : full);
    }
    return out;
  }

  function resolveLocalFilePaths(list: unknown): string[] {
    if (list === undefined) return [];
    if (!Array.isArray(list)) throw new HttpError(400, '本地文件列表无效');
    if (list.length > 32) throw new HttpError(400, '单次最多附带 32 个文件');
    const out: string[] = [];
    for (const raw of list) {
      if (typeof raw !== 'string') throw new HttpError(400, '本地文件路径无效');
      const p = raw.trim();
      if (!p || /[\r\n\0]/.test(p) || /^(?:\\\\|\/\/)/.test(p) || !path.isAbsolute(p)) {
        throw new HttpError(400, '本地文件路径无效');
      }
      if (!fs.existsSync(p)) {
        throw new HttpError(400, `本地文件不存在：${path.basename(p) || p}`);
      }
      out.push(/\s/.test(p) ? `"${p}"` : p);
    }
    return out;
  }

  // Standing instructions for a new session (delegation rules + optional rich-output chart hints); delegated child tasks or generic CLIs never get them.
  function delegationInstructions(task: Pick<Task, 'delegation' | 'agent'>): string | undefined {
    if (task.delegation || !isDeepAgent(task.agent)) return undefined;
    const settings = store.settings();
    return composeSessionInstructions({
      host: task.agent,
      available: currentDelegatableAgents(),
      autoDelegate: settings.autoDelegate !== false,
      rules: settings.delegationRules ?? DEFAULT_DELEGATION_RULES,
      richOutputHints: settings.richOutputHints !== false,
    });
  }

  // Reviewers and advisors are read-only by launch flags, not only by their brief; every spawn of the task goes through here.
  function delegatedReadOnly(task: Pick<Task, 'delegation'>): { readOnly?: true; readOnlyGuard?: true } {
    return task.delegation?.mode ? { readOnly: true, readOnlyGuard: true } : {};
  }

  // Resolves the effective permission mode for a task spawn:
  // - Explicit mode from caller (e.g. parent -> child delegation / peer spawn) wins.
  // - Delegated child tasks inherit their parent's live session (or parent task's) permission mode.
  // - Normal root tasks read the target CLI's current global permission setting (default 'full').
  function resolveTaskPermissionMode(task: Pick<Task, 'agent' | 'delegation' | 'permissionMode'>, explicit?: PermissionMode): PermissionMode {
    if (explicit) return explicit;
    if (task.delegation) {
      const parent = store.getTask(task.delegation.parentTaskId);
      const parentSession = parent?.sessionId ? sessions.list().find(s => s.id === parent.sessionId) : undefined;
      if (parentSession?.permissionMode) return parentSession.permissionMode;
      if (parent?.permissionMode) return parent.permissionMode;
      if (task.permissionMode) return task.permissionMode;
    }
    return effectivePermissionMode(task.agent, store.settings().cliPrefs);
  }

  // `extra.delegation` and `extra.permissionMode` come only from internal collab callers, never from the HTTP body.
  function createTask(b: Record<string, unknown>, extra?: { delegation?: TaskDelegation; permissionMode?: PermissionMode }) {
    const body = b as Partial<CreateTaskBody>;
    const project = typeof body.projectId === 'string' ? store.getProject(body.projectId) : undefined;
    if (!project) throw new HttpError(400, '项目不存在');
    const agent = body.agent as AgentKind;
    if (!currentAgents().includes(agent)) throw new HttpError(400, `智能体不可用：${String(body.agent)}`);
    if (body.model !== undefined && !isValidModelForAgent(agent, body.model)) {
      throw new HttpError(400, '模型档位无效');
    }
    const rawEffort = typeof (b as { reasoningEffort?: unknown }).reasoningEffort === 'string'
      ? (b as { reasoningEffort: string }).reasoningEffort.trim().toLowerCase()
      : '';
    if (rawEffort && !isValidReasoningEffort(rawEffort)) {
      throw new HttpError(400, '推理档位无效');
    }
    const reasoningEffort = rawEffort && isValidReasoningEffort(rawEffort) && rawEffort !== '' ? rawEffort : undefined;
    const settings = store.settings();
    const rawModel = body.model !== undefined ? body.model : (agent === 'agy' ? settings.agyModel : '');
    const model = rawModel ? rawModel : undefined;
    const rawPrompt = typeof body.prompt === 'string' ? body.prompt : '';
    const files = resolveAttachments(body.attachments);
    const prompt = files.length
      ? (rawPrompt.trim() ? `${rawPrompt.trim()}\n${files.join(' ')}` : files.join(' '))
      : rawPrompt;
    const lastPrompt = extra?.delegation ? extra.delegation.brief : promptPreview(rawPrompt.trim() ? rawPrompt : prompt);
    let title = typeof body.title === 'string' ? body.title.trim() : '';
    let titleAuto = false;
    let fromPrompt = false;
    if (!title && rawPrompt.trim()) { title = titleFromPrompt(rawPrompt); fromPrompt = !!title; }
    if (!title) {
      const used = new Set(store.tasks().filter(t => t.projectId === project.id && !t.roomId).map(t => t.title));
      let n = 1;
      while (used.has(`新任务 ${n}`)) n++;
      title = `新任务 ${n}`;
      titleAuto = true;
    }
    const now = Date.now();
    const permissionMode = resolveTaskPermissionMode({ agent, delegation: extra?.delegation }, extra?.permissionMode);
    const cliMeta = getCliTool(agent, settings);
    const task: Task = {
      id: crypto.randomUUID(), projectId: project.id, title, titleAuto, prompt, color: pickColor(store.tasks()),
      agent, ...(model && { model }), ...(reasoningEffort && { reasoningEffort }), permissionMode, sessionId: null, createdAt: now,
      phase: 'active', phaseSince: now, lastActiveAt: now, ...(lastPrompt && { lastPrompt }),
      ...(extra?.delegation && { delegation: extra.delegation }),
    };
    let session;
    try {
      session = sessions.spawn({
        taskId: task.id, projectId: project.id, agent, cwd: project.path, prompt, model, reasoningEffort,
        permissionMode, cliMeta, ...delegatedReadOnly(task),
        instructions: delegationInstructions(task),
        cols: typeof body.cols === 'number' ? body.cols : undefined,
        rows: typeof body.rows === 'number' ? body.rows : undefined,
      });
    } catch (e) {
      throw new HttpError(500, `启动失败：${(e as Error).message}`);
    }
    task.sessionId = session.id;
    store.addTask(task);
    store.saveSession(session);
    collab.syncProjectPeers(project.id);
    broadcast({ t: 'task', task });
    broadcast({ t: 'session', session });
    if (fromPrompt) aiRetitle(task.id, title, rawPrompt);
    return { task, session };
  }

  function renameTask(id: string, b: Record<string, unknown>): Task {
    const body = b as Partial<RenameTaskBody>;
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (!title) throw new HttpError(400, '任务标题不能为空');
    const old = store.getTask(id);
    if (!old) throw new HttpError(404, '任务不存在');
    if ([...title].length > 80) throw new HttpError(400, '任务标题太长');
    const task: Task = { ...old, title, titleAuto: false };
    store.updateTask(task);
    collab.syncProjectPeers(task.projectId);
    broadcast({ t: 'task', task });
    return task;
  }

  function setPhase(task: Task, phase: TaskPhase): Task {
    const next: Task = { ...task, phase, phaseSince: Date.now() };
    store.updateTask(next);
    collab.syncProjectPeers(next.projectId);
    broadcast({ t: 'task', task: next });
    return next;
  }

  // Ends the process of a delegated task and archives it with its outcome (the session record stays).
  function closeDelegation(task: Task, outcome: 'accepted' | 'canceled'): Task {
    if (task.sessionId) sessions.kill(task.sessionId);
    const now = Date.now();
    const next: Task = { ...task, phase: 'archived', phaseSince: now, ...(task.delegation && { delegation: { ...task.delegation, outcome, settledAt: now } }) };
    store.updateTask(next);
    collab.onChildSettled(next);
    collab.syncProjectPeers(next.projectId);
    broadcast({ t: 'task', task: next });
    return next;
  }

  // A main task that is archived or deleted takes its open delegated tasks with it.
  function cancelChildrenOf(parentIds: ReadonlySet<string>): void {
    if (!parentIds.size) return;
    for (const t of [...store.tasks()]) {
      if (t.delegation && t.phase !== 'archived' && parentIds.has(t.delegation.parentTaskId)) closeDelegation(t, 'canceled');
    }
  }

  function archiveTask(id: string): Task {
    const task = store.getTask(id);
    if (!task) throw new HttpError(404, '任务不存在');
    if (task.roomId) throw new HttpError(409, '群聊大厅成员任务请在大厅内操作');
    let archived: Task;
    if (task.delegation && task.phase !== 'archived') {
      archived = closeDelegation(task, 'canceled');
    } else {
      if (task.sessionId) sessions.kill(task.sessionId);
      archived = setPhase(task, 'archived');
    }
    cancelChildrenOf(new Set([task.id]));
    return archived;
  }

  // Approved tasks left alone past the limit (default 1 day), or unapproved active exited tasks untouched for 14 days,
  // with no running session, move to 已归档 (待验收 is never auto-archived).
  const archiveMs = autoArchiveMs(process.env.WORKBENCH_AUTO_ARCHIVE_DAYS);
  const archiveInactiveMs = autoArchiveInactiveMs(process.env.WORKBENCH_AUTO_ARCHIVE_INACTIVE_DAYS);
  function autoArchive() {
    if (!archiveMs && !archiveInactiveMs) return;
    const now = Date.now();
    const live = new Set(sessions.list().filter(s => s.status !== 'exited').map(s => s.id));
    const stale = staleTasks(store.tasks(), live, now, archiveMs, archiveInactiveMs);
    if (!stale.length) return;
    const updated = stale.map(t => ({ ...t, phase: 'archived' as const, phaseSince: now }));
    store.updateTasks(updated);
    for (const pid of new Set(updated.map(t => t.projectId))) collab.syncProjectPeers(pid);
    for (const task of updated) broadcast({ t: 'task', task });
    cancelChildrenOf(new Set(updated.map(t => t.id)));
  }
  autoArchive();
  for (const p of store.projects()) collab.syncProjectPeers(p.id);
  const archiveTimer = setInterval(autoArchive, 3600_000);
  archiveTimer.unref();

  function archiveStoppedTasks(projectId: string): ArchiveStoppedResult {
    const project = store.getProject(projectId);
    if (!project) throw new HttpError(404, '项目不存在');
    const now = Date.now();
    const live = new Set(sessions.list().filter(s => s.status !== 'exited').map(s => s.id));
    const allTasks = store.tasks();
    const parentsWithOpenKids = new Set<string>();
    for (const t of allTasks) {
      if (t.delegation && t.phase !== 'archived') parentsWithOpenKids.add(t.delegation.parentTaskId);
    }
    const targets = allTasks.filter(
      t => !t.roomId
        && t.projectId === project.id
        && t.phase !== 'archived'
        && t.phase !== 'review'
        && !parentsWithOpenKids.has(t.id)
        && !(t.sessionId && live.has(t.sessionId)),
    );
    const updated = targets.map(t => ({ ...t, phase: 'archived' as const, phaseSince: now }));
    store.updateTasks(updated);
    collab.syncProjectPeers(project.id);
    for (const task of updated) broadcast({ t: 'task', task });
    cancelChildrenOf(new Set(updated.map(t => t.id)));
    return { tasks: updated };
  }

  // Spawns a session for the task and makes it the current one; the old session is killed and forgotten so a task never piles up dead ones.
  function replaceSession(
    task: Task, project: Project, prev: SessionInfo | undefined,
    o: { prompt: string; resume?: string; cols?: number; rows?: number; migrateCollab?: boolean; extractSystemQueue?: boolean }, patch: Partial<Task> = {},
  ): { task: Task; session: SessionInfo; extractedSystem: ReturnType<SessionManager['extractQueuedSystem']> } {
    const merged = { ...task, ...patch };
    const settings = store.settings();
    const switchedAgent = Boolean(patch.agent && patch.agent !== task.agent);
    const candidateModel = switchedAgent
      ? (merged.agent === 'agy' ? settings.agyModel : undefined)
      : merged.model;
    const model = candidateModel && isValidModelForAgent(merged.agent, candidateModel) ? candidateModel : undefined;
    const reasoningEffort = switchedAgent ? undefined : merged.reasoningEffort;
    const permissionMode = resolveTaskPermissionMode(merged);
    const cliMeta = getCliTool(merged.agent, settings);
    let session;
    try {
      session = sessions.spawn({
        taskId: task.id, projectId: project.id, agent: merged.agent, cwd: project.path, model, reasoningEffort,
        permissionMode, cliMeta, ...delegatedReadOnly(merged), instructions: delegationInstructions(merged),
        prompt: o.prompt, resume: o.resume, cols: o.cols, rows: o.rows,
      });
    } catch (e) {
      throw new HttpError(500, `启动失败：${(e as Error).message}`);
    }
    // Extract queued non-silent system items ONLY after the replacement PTY has spawned successfully,
    // so a failed spawn leaves the old session's FIFO order and queuedAt timestamps completely untouched.
    const extractedSystem = prev && o.extractSystemQueue ? sessions.extractQueuedSystem(prev.id) : [];
    if (prev) {
      if (o.migrateCollab) collab.migrateSessionState(prev.id, session.id);
      else collab.clearSessionState(prev.id);
      activity.onRemove(prev.id);
      streamWatcher.onRemoveSession(prev.id);
      sessions.remove(prev.id);
      store.removeSession(prev.id);
    }
    const next: Task = { ...merged, ...(model ? { model } : {}), permissionMode, sessionId: session.id, lastActiveAt: session.startedAt };
    if (!model) delete next.model;
    store.updateTask(next);
    store.saveSession(session);
    if (next.delegation) collab.onChildSessionReplaced(next);
    collab.syncProjectPeers(project.id);
    broadcast({ t: 'task', task: next });
    broadcast({ t: 'session', session });
    return { task: next, session, extractedSystem };
  }

  // Native session id to reopen for an exited session, if its conversation still exists.
  function resumableNative(prev: SessionInfo | undefined): string | undefined {
    if (!prev || !isDeepAgent(prev.agent)) return undefined;
    const native = canResume(prev) ? prev.nativeSessionId! : undefined;
    if (native && prev.agent === 'claude') return claudeResumeId(native, prev.transcriptPath);
    if (native && prev.agent === 'agy') return agyResumeId(native, prev.transcriptPath);
    if (native && prev.agent === 'pi') return piResumeId(native, prev.transcriptPath);
    return native;
  }

  // New session for an existing task: reopens the last conversation unless asked for a fresh one.
  // With no conversation to reopen it refuses (409 no-conversation) instead of silently replacing the old session.
  function resumeTask(id: string, b: Record<string, unknown>): ResumeResult {
    const body = b as Partial<ResumeTaskBody>;
    const task = store.getTask(id);
    if (!task) throw new HttpError(404, '任务不存在');
    if (task.roomId) throw new HttpError(409, '群聊大厅成员会话由大厅自动托管，请在群聊内直接 @ 唤醒');
    const project = store.getProject(task.projectId);
    if (!project) throw new HttpError(400, '项目不存在');
    if (!currentAgents().includes(task.agent)) throw new HttpError(400, `智能体不可用：${task.agent}`);
    const prev = task.sessionId ? sessions.list().find(s => s.id === task.sessionId) : undefined;
    if (prev && prev.status !== 'exited') throw new HttpError(409, '会话还在运行');
    const native = body.fresh === true ? undefined : resumableNative(prev);
    if (body.fresh !== true && native === undefined) throw new HttpError(409, '上次会话没有对话记录', 'no-conversation');
    const { task: next, session } = replaceSession(task, project, prev, {
      prompt: '', resume: native,
      cols: typeof body.cols === 'number' ? body.cols : undefined,
      rows: typeof body.rows === 'number' ? body.rows : undefined,
    });
    return { task: next, session, resumed: native !== undefined, ...(prev && { replacedSessionId: prev.id }) };
  }

  function dismissInterrupted() {
    const cleared = sessions.clearInterrupted();
    store.saveSessions(cleared);
    for (const session of cleared) broadcast({ t: 'session', session });
    return { ok: true };
  }

  function resumeInterrupted(b: Record<string, unknown>): ResumeInterruptedResult {
    const cols = typeof b.cols === 'number' ? b.cols : undefined;
    const rows = typeof b.rows === 'number' ? b.rows : undefined;
    const byId = new Map(sessions.list().map(s => [s.id, s]));
    const avail = new Set(currentAgents());
    const candidates = store.tasks()
      .filter(t => {
        if (t.roomId || t.phase === 'archived' || !t.sessionId) return false;
        const s = byId.get(t.sessionId);
        return !!s && s.status === 'exited' && s.interrupted === true;
      })
      .sort((a, b) => (a.lastActiveAt ?? a.createdAt) - (b.lastActiveAt ?? b.createdAt));

    const resumed: ResumeResult[] = [];
    let skipped = 0;
    for (const task of candidates) {
      const prev = task.sessionId ? byId.get(task.sessionId) : undefined;
      const project = store.getProject(task.projectId);
      const native = prev && project && avail.has(task.agent) ? resumableNative(prev) : undefined;
      if (!prev || !project || !native) {
        skipped++;
        continue;
      }
      try {
        const r = replaceSession(task, project, prev, { prompt: '', resume: native, cols, rows });
        resumed.push({ task: r.task, session: r.session, resumed: true, replacedSessionId: prev.id });
      } catch {
        skipped++;
      }
    }
    const cleared = sessions.clearInterrupted();
    store.saveSessions(cleared);
    for (const session of cleared) broadcast({ t: 'session', session });
    return { resumed, skipped };
  }

  function addCard(task: Task, sessionId: string, kind: Card['kind'], text: string, meta?: Card['meta']): Card {
    const card: Card = { id: crypto.randomUUID(), taskId: task.id, sessionId, kind, body: capBody(text), createdAt: Date.now(), ...(meta && { meta }) };
    store.addCard(card);
    broadcast({ t: 'card', card });
    streamWatcher.onTaskChange(task.id);
    return card;
  }

  // Pastes text into the task's current session, queued until it is idle; an exited session is reopened first.
  function pasteIntoTask(
    task: Task, project: Project, prev: SessionInfo | undefined, text: string, size: { cols?: number; rows?: number }, patch: Partial<Task>,
    errors: { noSession: string; noConversation: string },
    enqueueOpts?: EnqueueOptions,
  ): { task: Task; session: SessionInfo } {
    if (!prev) throw new HttpError(400, errors.noSession);
    const system = enqueueOpts?.system === true;
    if (prev.status !== 'exited') {
      const next: Task = system ? { ...task, ...patch } : { ...task, ...patch, lastActiveAt: Date.now() };
      store.updateTask(next);
      broadcast({ t: 'task', task: next });
      sessions.enqueue(prev.id, text, enqueueOpts);
      return { task: next, session: prev };
    }
    const native = resumableNative(prev);
    if (!native) throw new HttpError(400, errors.noConversation);
    const r = replaceSession(task, project, prev, { prompt: '', resume: native, ...size }, patch);
    sessions.enqueue(r.session.id, text, enqueueOpts);
    return r;
  }

  const feedbackReplays = new Map<string, { expires: number; result: FeedbackResult }>();
  const switching = new Set<string>();

  function feedback(
    id: string,
    b: Record<string, unknown>,
    opts?: { allowImmediate?: boolean; allowLocalPaths?: boolean; allowGeneralAttachments?: boolean; allowDraftIgnore?: boolean },
  ): FeedbackResult {
    if (switching.has(id)) throw new HttpError(409, '正在切换智能体，请稍候再发送', 'switching');
    const body = b as Partial<FeedbackBody>;
    const task = store.getTask(id);
    if (!task) throw new HttpError(404, '任务不存在');
    if (task.roomId) throw new HttpError(409, '群聊大厅成员请在大厅内通过 @ 发送消息');
    if (body.clientMsgId !== undefined && (typeof body.clientMsgId !== 'string' || !/^[\w-]{1,64}$/.test(body.clientMsgId))) {
      throw new HttpError(400, 'clientMsgId 格式无效');
    }
    const replayKey = body.clientMsgId ? `${task.id}:${body.clientMsgId}` : undefined;
    const now = Date.now();
    if (replayKey) {
      for (const [key, entry] of feedbackReplays) {
        if (entry.expires > now) break;
        feedbackReplays.delete(key);
      }
      const prior = feedbackReplays.get(replayKey);
      if (prior) return prior.result;
    }
    if (typeof body.expectedSessionId === 'string' && body.expectedSessionId && task.sessionId && body.expectedSessionId !== task.sessionId) {
      throw new HttpError(409, '会话已切换，请刷新后重试', 'session-changed');
    }
    const rawText = typeof body.text === 'string' ? body.text.trim() : '';
    if (body.filePaths !== undefined && !opts?.allowLocalPaths) {
      throw new HttpError(403, '当前入口不支持附加本地路径');
    }
    const files = [
      ...resolveAttachments(body.attachments, { allowGeneral: opts?.allowGeneralAttachments }),
      ...(opts?.allowLocalPaths ? resolveLocalFilePaths(body.filePaths) : []),
    ];
    if (!rawText && !files.length) throw new HttpError(400, '反馈不能为空');
    const text = files.length ? (rawText ? `${rawText}\n${files.join(' ')}` : files.join(' ')) : rawText;
    if (body.mode !== 'new' && body.mode !== 'same') throw new HttpError(400, '反馈方式无效');
    const project = store.getProject(task.projectId);
    if (!project) throw new HttpError(400, '项目不存在');
    if (!currentAgents().includes(task.agent)) throw new HttpError(400, `智能体不可用：${task.agent}`);
    const prev = task.sessionId ? sessions.list().find(s => s.id === task.sessionId) : undefined;
    const size = { cols: typeof body.cols === 'number' ? body.cols : undefined, rows: typeof body.rows === 'number' ? body.rows : undefined };
    const active = { phase: 'active' as const, phaseSince: Date.now() };
    let next: Task;
    let session: SessionInfo;
    if (body.mode === 'new') {
      const lastResult = store.getTaskCards(task.id).filter(c => c.kind === 'result').at(-1);
      ({ task: next, session } = replaceSession(task, project, prev, { prompt: feedbackPrompt(task, lastResult?.body, text), ...size }, active));
    } else {
      const immediate = opts?.allowImmediate === true && body.fromStream === true;
      const draftAction = opts?.allowDraftIgnore === true && body.draftAction === 'ignore' ? 'ignore' : 'guard';
      const draftSeq = typeof body.draftSeq === 'number' && Number.isInteger(body.draftSeq) && body.draftSeq >= 0
        ? body.draftSeq
        : undefined;
      ({ task: next, session } = pasteIntoTask(task, project, prev, text, size, active, {
        noSession: '任务没有会话，请用新会话继续', noConversation: '原会话没有对话记录，请用新会话继续',
      }, { immediate, draftAction, draftSeq }));
    }
    const card = addCard(next, session.id, 'feedback', text);
    const result = { task: next, session, card };
    if (replayKey) {
      feedbackReplays.set(replayKey, { expires: now + FEEDBACK_REPLAY_MS, result: { ...result, session: { ...session } } });
      if (feedbackReplays.size > FEEDBACK_REPLAY_LIMIT) {
        const oldest = feedbackReplays.keys().next().value;
        if (oldest !== undefined) feedbackReplays.delete(oldest);
      }
    }
    return result;
  }

  // Makes a handoff card with the target agent (an excerpt of the transcript if that fails) and starts the target on the task.
  async function switchAgent(
    id: string,
    b: Record<string, unknown>,
    opts?: { assertStillAuthorized?: () => void },
  ): Promise<SwitchResult> {
    const body = b as Partial<SwitchAgentBody>;
    const agent = body.agent as AgentKind;
    if (!currentAgents().includes(agent)) throw new HttpError(400, `智能体不可用：${String(body.agent)}`);
    const first = store.getTask(id);
    if (!first) throw new HttpError(404, '任务不存在');
    if (first.roomId) throw new HttpError(409, '群聊成员的 CLI 绑定请在「职位工牌」中调整');
    if (first.delegation?.mode && !isDeepAgent(agent)) throw new HttpError(400, '只读评审和方案任务只能换到支持只读模式的 CLI');
    const project = store.getProject(first.projectId);
    if (!project) throw new HttpError(400, '项目不存在');
    if (switching.has(id)) throw new HttpError(409, '正在换 agent');
    switching.add(id);
    let frozenSessionId: string | undefined;
    try {
      const current = (t: Task) => (t.sessionId ? sessions.list().find(s => s.id === t.sessionId) : undefined);
      const before = current(first);
      if (before) {
        // Freeze the old session's queue BEFORE snapshotting so queued items cannot simultaneously drain into
        // the old CLI AND be carried into the new agent (unfrozen in `finally` if switching fails).
        sessions.setQueuePaused(before.id, true);
        frozenSessionId = before.id;
      }
      // Carry any already-queued human messages into the handoff note so replacing the old session never drops them
      // while still letting the user switch away from a rate-limited or wedged session.
      const queuedTexts = before
        ? sessions.getPendingInputs(before.id).filter(p => p.state === 'queued').map(p => p.text.trim()).filter(Boolean)
        : [];
      const rawNote = typeof body.note === 'string' ? body.note.trim() || undefined : undefined;
      const queuedNote = queuedTexts.length
        ? `原会话尚未送达的排队消息（请一并处理）：\n${queuedTexts.map((t, i) => `${i + 1}. ${t}`).join('\n')}`
        : undefined;
      const note = [rawNote, queuedNote].filter(Boolean).join('\n\n') || undefined;
      const from = before?.agent ?? first.agent;
      const healedAgyId = from === 'agy' && before ? agyResumeId(before.nativeSessionId, before.transcriptPath) : undefined;
      const tp = (healedAgyId ? agyTranscriptFile(healedAgyId) : undefined) ?? before?.transcriptPath;
      const input: HandoffInput = {
        task: first, from, to: agent, cards: store.getTaskCards(id),
        turns: tp ? readTranscript(from, tp) : [],
        transcriptPath: tp, note, limit: before?.limit,
      };
      const generated = await generateCard(agent, generatorPrompt(input), { cwd: project.path, stateDir: cfg.stateDir, available: currentAgents() });
      opts?.assertStillAuthorized?.();
      const task = store.getTask(id);
      if (!task) throw new HttpError(404, '任务已删除');
      const prev = current(task);
      const card = generated ?? fallbackCard(input);
      const { task: next, session } = replaceSession(task, project, prev, {
        prompt: handoffPrompt(task, card, { from, transcriptPath: input.transcriptPath, note, limit: !!input.limit }),
        cols: typeof body.cols === 'number' ? body.cols : undefined,
        rows: typeof body.rows === 'number' ? body.rows : undefined,
      }, { agent, phase: 'active', phaseSince: Date.now() });
      const saved = addCard(next, session.id, 'handoff', card, { from, to: agent, generated: generated !== null });
      return { task: next, session, card: saved, generated: generated !== null };
    } finally {
      if (frozenSessionId) sessions.setQueuePaused(frozenSessionId, false);
      switching.delete(id);
    }
  }

  // Same-CLI lossless phase relay: preserves taskId, buffers concurrent delegation callbacks & pending inputs,
  // flushes usage attribution before detaching the old session, migrates collab obligations/hops, and rolls back cleanly on spawn failure.
  function relayTask(id: string, b: Record<string, unknown>): RelayResult {
    const body = b as Partial<RelayTaskBody>;
    const first = store.getTask(id);
    if (!first) throw new HttpError(404, '任务不存在');
    if (first.roomId) throw new HttpError(409, '群聊成员请在大厅诊断栏使用「无损重置」接力');
    if (first.phase === 'archived') throw new HttpError(409, '已归档任务无法阶段接力');
    const project = store.getProject(first.projectId);
    if (!project) throw new HttpError(400, '项目不存在');
    const agent = first.agent;
    if (!currentAgents().includes(agent)) throw new HttpError(400, `智能体不可用：${agent}`);
    if (body.model !== undefined && body.model !== '' && !isValidModelForAgent(agent, body.model)) {
      throw new HttpError(400, '模型档位无效');
    }
    const rawEffort = typeof body.reasoningEffort === 'string' ? body.reasoningEffort.trim().toLowerCase() : '';
    if (rawEffort && (!isValidReasoningEffort(rawEffort) || rawEffort === '')) {
      throw new HttpError(400, '推理档位无效');
    }
    const nextEffort = rawEffort && isValidReasoningEffort(rawEffort) && rawEffort !== '' ? rawEffort : first.reasoningEffort;
    if (switching.has(id)) throw new HttpError(409, '任务正在切换或接力中，请稍候');

    switching.add(id);
    const buffer: RelayBufferedDelivery[] = [];
    relayBuffers.set(id, buffer);
    let frozenSessionId: string | undefined;
    let newSessionId: string | undefined;

    try {
      const prev = first.sessionId ? sessions.list().find(s => s.id === first.sessionId) : undefined;
      if (prev) {
        sessions.setQueuePaused(prev.id, true);
        frozenSessionId = prev.id;
      }

      // Flush usage accounting BEFORE detaching prev so its final transcript segment stays bound to this taskId.
      try { cfg.usage.scan(); } catch { /* best-effort */ }

      const pendingTexts = prev
        ? sessions.getPendingInputs(prev.id).filter(p => p.state === 'queued' || p.state === 'sending').map(p => p.text.trim()).filter(Boolean)
        : [];
      const rawNote = typeof body.note === 'string' ? body.note.trim() || undefined : undefined;
      const healedAgyId = agent === 'agy' && prev ? agyResumeId(prev.nativeSessionId, prev.transcriptPath) : undefined;
      const tp = (healedAgyId ? agyTranscriptFile(healedAgyId) : undefined) ?? prev?.transcriptPath;
      const cardText = buildDeterministicCheckpointCard({
        task: first,
        cwd: project.path,
        cards: store.getTaskCards(id),
        turns: tp ? readTranscript(agent, tp) : [],
        transcriptPath: tp,
        children: collab.listChildSnapshots(id),
        note: rawNote,
        pendingInputs: pendingTexts,
      });

      const patch: Partial<Task> = {
        phase: 'active',
        phaseSince: Date.now(),
        ...(body.model !== undefined ? { model: body.model || undefined } : {}),
        ...(nextEffort !== undefined ? { reasoningEffort: nextEffort } : {}),
      };
      const { task: next, session, extractedSystem } = replaceSession(
        first, project, prev,
        {
          prompt: relayPrompt(first, cardText, { transcriptPath: tp }),
          cols: typeof body.cols === 'number' ? body.cols : undefined,
          rows: typeof body.rows === 'number' ? body.rows : undefined,
          migrateCollab: true,
          extractSystemQueue: true,
        },
        patch,
      );
      newSessionId = session.id;
      const saved = addCard(next, session.id, 'handoff', cardText, { from: agent, to: agent, generated: true, relay: true });
      let migratedBuffered = 0;
      const toMigrate = [...extractedSystem, ...buffer.splice(0)];
      if (toMigrate.length > 0) {
        for (const item of toMigrate) {
          if (item.shouldDeliver && !item.shouldDeliver()) {
            item.onDeliveryFailed?.();
            continue;
          }
          sessions.enqueue(session.id, item.text, {
            system: item.system,
            queuedAt: item.queuedAt,
            tag: item.tag,
            coalesceGroup: item.coalesceGroup,
            shouldDeliver: item.shouldDeliver,
            coalesceWaitMs: item.coalesceWaitMs,
            onDelivered: item.onDelivered,
            onDeliveryFailed: item.onDeliveryFailed,
          });
          migratedBuffered++;
        }
      }
      return { task: next, session, card: saved, migratedPending: pendingTexts.length, migratedBuffered };
    } catch (e) {
      // Spawn failed: old session's queue was never mutated (exact FIFO & queuedAt preserved);
      // flush any callbacks buffered during the failed attempt back into prev before unpausing.
      if (frozenSessionId) {
        for (const item of buffer.splice(0)) {
          if (item.shouldDeliver && !item.shouldDeliver()) {
            item.onDeliveryFailed?.();
            continue;
          }
          sessions.enqueue(frozenSessionId, item.text, {
            system: item.system,
            queuedAt: item.queuedAt,
            tag: item.tag,
            coalesceGroup: item.coalesceGroup,
            shouldDeliver: item.shouldDeliver,
            coalesceWaitMs: item.coalesceWaitMs,
            onDelivered: item.onDelivered,
            onDeliveryFailed: item.onDeliveryFailed,
          });
        }
        sessions.setQueuePaused(frozenSessionId, false);
      }
      throw e;
    } finally {
      relayBuffers.delete(id);
      if (frozenSessionId && !newSessionId) sessions.setQueuePaused(frozenSessionId, false);
      switching.delete(id);
    }
  }

  function saveCheckpoint(taskId: string, rawNote: unknown): CheckpointResult {
    const task = store.getTask(taskId);
    if (!task) throw new HttpError(404, '任务不存在');
    const note = typeof rawNote === 'string' ? rawNote.trim() : '';
    if (!note) throw new HttpError(400, '检查点说明不能为空');
    const sid = task.sessionId ?? '';
    const card = addCard(task, sid, 'handoff', capBody(note), { from: task.agent, to: task.agent, checkpoint: true });
    return { taskId: task.id, card };
  }

  // Sends a card to another task (queued like feedback 'same') or to a new task.
  function forward(cardId: string, b: Record<string, unknown>): ForwardResult {
    const body = b as Partial<ForwardBody>;
    const card = store.getCard(cardId);
    if (!card) throw new HttpError(404, '卡片不存在');
    if (!card.body.trim()) throw new HttpError(400, '卡片内容为空');
    const source = store.getTask(card.taskId);
    if (!source) throw new HttpError(404, '任务不存在');
    const replyBack = body.replyBack === true;
    const sourceAgent = sessions.list().find(s => s.id === card.sessionId)?.agent ?? source.agent;
    const text = forwardText(
      { title: source.title, agent: sourceAgent },
      card.body,
      typeof body.note === 'string' ? body.note : undefined,
      { replyBack },
    );
    const to = body.to as Partial<{ taskId: string; projectId: string; agent: AgentKind }> | undefined;
    const size = { cols: typeof body.cols === 'number' ? body.cols : undefined, rows: typeof body.rows === 'number' ? body.rows : undefined };
    let task: Task;
    let session: SessionInfo;
    if (to && typeof to.taskId === 'string') {
      const target = store.getTask(to.taskId);
      if (!target) throw new HttpError(404, '目标任务不存在');
      if (target.roomId) throw new HttpError(409, '不能将普通卡片直接转发到群聊大厅成员任务');
      if (target.id === source.id) throw new HttpError(400, '不能转发给同一个任务');
      if (switching.has(target.id)) throw new HttpError(409, '目标任务正在切换智能体，请稍候重试', 'switching');
      const project = store.getProject(target.projectId);
      if (!project) throw new HttpError(400, '项目不存在');
      if (!currentAgents().includes(target.agent)) throw new HttpError(400, `智能体不可用：${target.agent}`);
      const prev = target.sessionId ? sessions.list().find(s => s.id === target.sessionId) : undefined;
      const msg = '目标任务没有可续接的对话，请转发到新任务';
      let obligationId: string | undefined;
      let boundSessionId = prev?.id ?? '';
      let deliveryToken = 0;
      ({ task, session } = pasteIntoTask(
        target, project, prev, text, size,
        { phase: 'active', phaseSince: Date.now() },
        { noSession: msg, noConversation: msg },
        replyBack
          ? {
              system: true,
              onDelivered: () => {
                const sid = store.getTask(target.id)?.sessionId ?? boundSessionId;
                if (sid) deliveryToken = collab.onSystemDelivered(sid, 1, obligationId);
              },
              onDeliveryFailed: () => {
                const sid = store.getTask(target.id)?.sessionId ?? boundSessionId;
                if (sid) collab.onSystemDeliveryFailed(sid, deliveryToken, obligationId);
              },
            }
          : undefined,
      ));
      boundSessionId = session.id;
      if (replyBack) {
        obligationId = collab.registerReplyBack({
          targetTaskId: task.id,
          targetSessionId: session.id,
          sourceTaskId: source.id,
          hop: 1,
          immediateArm: false,
        });
      }
    } else if (to && typeof to.projectId === 'string') {
      ({ task, session } = createTask({ projectId: to.projectId, agent: to.agent, prompt: text, title: [...`转发：${source.title}`].slice(0, 80).join(''), ...size }));
      if (replyBack) {
        collab.seedSessionHop(session.id, 1);
        collab.registerReplyBack({
          targetTaskId: task.id,
          targetSessionId: session.id,
          sourceTaskId: source.id,
          hop: 1,
          immediateArm: true,
        });
      }
    } else {
      throw new HttpError(400, '没有指定转发目标');
    }
    const saved = addCard(task, session.id, 'forward', text, {
      sourceTaskId: source.id,
      sourceCardId: card.id,
      ...(replyBack && { replyBack: true }),
    });
    return { task, session, card: saved, ...(replyBack && { replyBack: true }) };
  }

  // A finished turn becomes a result card and moves the task to 待验收.
  function onStop(body: HookBody) {
    const session = sessions.list().find(s => s.id === body.sessionId);
    const task = session ? store.getTask(session.taskId) : undefined;
    if (!session || !task || task.sessionId !== session.id) return;
    // Ignore late Stop hooks emitted by a delegated child whose process is still winding down after closeDelegation().
    if (task.delegation && task.phase === 'archived') return;
    const p = (body.payload ?? {}) as Record<string, unknown>;
    const lim = detectLimit(session.agent, 'Stop', p);
    const turnErr = lim ? null : extractHookTurnError('Stop', p);
    if (task.roomId) {
      const canceled = Boolean(turnErr) || (typeof p.error === 'string' && p.error.trim() !== '');
      const replyText = lim ? null : (lastReply(session.agent, body.payload) ?? null);
      void rooms.onMemberStop({
        task,
        session,
        replyText,
        canceledOrLimit: Boolean(lim || canceled),
        ...(lim
          ? { failure: { kind: 'limit', message: lim.message } }
          : turnErr
            ? { failure: { kind: 'error', message: turnErr.detail ? `${turnErr.message}：${turnErr.detail}` : turnErr.message } }
            : {}),
      });
      return;
    }
    if (lim) {
      collab.onPrimaryStop({ task, session, replyText: '', canceledOrLimit: true, failure: { kind: 'limit', message: lim.message } });
      return; // out of quota, not a result
    }
    if (turnErr) {
      const errMsg = turnErr.detail ? `${turnErr.message}：${turnErr.detail}` : turnErr.message;
      collab.onPrimaryStop({
        task,
        session,
        replyText: '',
        canceledOrLimit: true,
        failure: { kind: 'error', message: errMsg },
      });
      return; // runtime/network error or canceled turn: keep task active (needs_you), never mark 待验收
    }
    const replyText = lastReply(session.agent, body.payload);
    const card = addCard(task, session.id, 'result', replyText ?? '（没有拿到这一轮的最后回复，请看终端）');
    setPhase(task, 'review');
    collab.onPrimaryStop({
      task,
      session,
      replyText: replyText ?? card.body,
      resultCardId: card.id,
      canceledOrLimit: false,
    });
    void refreshGit(task.projectId); // the turn probably changed files
  }

  // The latest prompt of the task's current session (second line under the title) and user-initiated turn recency.
  function updateLastPrompt(body: HookBody, userTurn: boolean) {
    const p = (body.payload ?? {}) as Record<string, unknown>;
    const text = body.event === 'UserPromptSubmit' ? p.prompt : body.event === 'PreInvocation' ? p.lastUserInput : undefined;
    const preview = typeof text === 'string' && !text.trimStart().startsWith('/') && !isSystemPromptText(text) ? promptPreview(text) : '';
    if (!preview && !userTurn) return;
    const session = sessions.list().find(s => s.id === body.sessionId);
    const old = session ? store.getTask(session.taskId) : undefined;
    if (!old || old.sessionId !== body.sessionId) return;
    // A delegated task's launch prompt opens with the same boilerplate for every task: keep showing its brief.
    if (old.delegation && typeof text === 'string' && stripUnsafeControlChars(text).trim() === stripUnsafeControlChars(old.prompt).trim()) return;
    const nextPreview = preview || old.lastPrompt;
    const nextActive = userTurn ? Date.now() : old.lastActiveAt;
    if (nextPreview === old.lastPrompt && nextActive === old.lastActiveAt) return;
    const task: Task = {
      ...old,
      ...(nextPreview !== undefined && { lastPrompt: nextPreview }),
      ...(nextActive !== undefined && { lastActiveAt: nextActive }),
    };
    store.updateTask(task);
    broadcast({ t: 'task', task });
  }

  // The first-line title is already showing; a short headless call of the task's agent writes a better one.
  // Applied only if the title is still the one we set (the user has not renamed the task meanwhile).
  function aiRetitle(taskId: string, shown: string, text: string): void {
    if (!store.settings().aiTitles) return;
    const task = store.getTask(taskId);
    const project = task ? store.getProject(task.projectId) : undefined;
    if (!task || !project || !isDeepAgent(task.agent) || task.agent === 'agy') return;
    void runHeadless(task.agent, titlePrompt(text), { cwd: project.path, stateDir: cfg.stateDir, timeoutMs: 60_000, what: '生成标题' })
      .then(out => {
        const title = out ? titleFromReply(out) : '';
        if (!title) return;
        const cur = store.getTask(taskId);
        if (!cur || cur.title !== shown || title === shown) return;
        const next: Task = { ...cur, title, titleAuto: false };
        store.updateTask(next);
        broadcast({ t: 'task', task: next });
      })
      .catch(e => console.warn(`[titles] 应用标题失败：${(e as Error).message}`));
  }

  // First usable prompt of an auto-titled task becomes its title.
  function autoRename(body: HookBody) {
    const p = (body.payload ?? {}) as Record<string, unknown>;
    const text = body.event === 'UserPromptSubmit' ? p.prompt : body.event === 'PreInvocation' ? p.lastUserInput : undefined;
    if (typeof text !== 'string' || text.trimStart().startsWith('/') || isSystemPromptText(text)) return;
    const taskId = sessions.list().find(s => s.id === body.sessionId)?.taskId;
    const old = taskId ? store.getTask(taskId) : undefined;
    if (!old || !old.titleAuto) return;
    const title = titleFromPrompt(text);
    if (!title) return;
    const task: Task = { ...old, title, titleAuto: false };
    store.updateTask(task);
    broadcast({ t: 'task', task });
    aiRetitle(task.id, title, text);
  }

  function listDirs(q: URLSearchParams): DirListing {
    if (q.get('drives')) {
      const entries: DirListing['entries'] = [];
      if (process.platform !== 'win32') {
        // No drive letters: the root, plus mounted volumes on macOS.
        entries.push({ name: '/', path: '/' });
        if (process.platform === 'darwin') {
          try {
            for (const d of fs.readdirSync('/Volumes', { withFileTypes: true })) {
              const full = `/Volumes/${d.name}`;
              let ok = d.isDirectory();
              // The boot volume is listed as a symlink to /.
              if (!ok && d.isSymbolicLink()) { try { ok = fs.statSync(full).isDirectory(); } catch { /* skip */ } }
              if (ok) entries.push({ name: d.name, path: full });
            }
          } catch { /* no /Volumes */ }
        }
        return { path: null, parent: null, entries };
      }
      for (let c = 65; c <= 90; c++) {
        const d = String.fromCharCode(c) + ':';
        if (fs.existsSync(`${d}\\`)) entries.push({ name: d, path: `${d}\\` });
      }
      return { path: null, parent: null, entries };
    }
    let raw = q.get('path')?.trim();
    if (!raw) {
      const last = store.projects().reduce<Project | undefined>((a, p) => (!a || p.createdAt >= a.createdAt ? p : a), undefined);
      // The desktop app's ROOT is its install folder; start from home there, next to the checkout otherwise.
      raw = last ? path.dirname(last.path) : process.env.WORKBENCH_BUNDLED === '1' ? os.homedir() : path.dirname(ROOT);
    }
    const abs = path.resolve(raw);
    let isDir = false;
    try { isDir = fs.statSync(abs).isDirectory(); } catch { /* not found */ }
    if (!isDir) throw new HttpError(400, `目录不存在：${abs}`);
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      throw new HttpError(400, `无法读取目录：${abs}`);
    }
    const entries: DirListing['entries'] = [];
    for (const d of dirents) {
      if (d.name.startsWith('$') || d.name === 'System Volume Information') continue;
      const full = path.join(abs, d.name);
      let ok = d.isDirectory();
      if (!ok && d.isSymbolicLink()) {
        try { ok = fs.statSync(full).isDirectory(); } catch { /* ignore */ }
      }
      if (ok) entries.push({ name: d.name, path: full });
    }
    entries.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true, sensitivity: 'base' }));
    const up = path.dirname(abs);
    return { path: abs, parent: up === abs ? null : up, entries };
  }

  // A link clicked in a terminal or context menu: opens the file in the editor / Explorer, never executes it.
  function openTarget(b: Record<string, unknown>): { action: string; path: string } {
    if (typeof b.target !== 'string') throw new HttpError(400, '缺少链接');
    const mode = b.mode === undefined ? 'default' : b.mode;
    if (mode !== 'default' && mode !== 'reveal' && mode !== 'editor') {
      throw new HttpError(400, '无效的打开方式');
    }
    try {
      const resolved = resolveOpenTarget(b.target);
      const action = openAction(resolved, fs.statSync(resolved.path).isDirectory(), findEditor(), process.platform, mode);
      runOpen(action);
      return { action: action.kind, path: resolved.path };
    } catch (e) {
      if (e instanceof OpenError) throw new HttpError(e.status, e.message);
      throw e;
    }
  }

  async function handleApi(req: http.IncomingMessage, res: http.ServerResponse, pathname: string) {
    const origin = req.headers.origin;
    if (origin !== undefined && !allowed.has(origin)) throw new HttpError(403, 'Origin 不被允许');
    if (pathname.includes('%')) safeDecode(pathname);
    const method = req.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD') sessions.markDesktopActive();
    if (method === 'POST' && (pathname === '/api/attachments' || pathname === '/api/attachments/image')) {
      const type = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      const ext = Object.hasOwn(IMAGE_EXT, type) ? IMAGE_EXT[type] : undefined;
      if (!ext) throw new HttpError(415, '只支持 PNG、JPEG、GIF、WebP 图片');
      const dir = path.join(cfg.stateDir, 'attachments');
      const name = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
      const target = path.join(dir, name);
      await streamToTempAttachment(req, MAX_ATTACHMENT, '图片', target, ext);
      return send(res, 200, { path: path.resolve(target), name });
    }
    if (method === 'POST' && pathname === '/api/attachments/file') {
      const rawNameHeader = req.headers['x-file-name'];
      const rawHeaderStr = typeof rawNameHeader === 'string' ? rawNameHeader.trim() : '';
      const decodedName = safeDecode(rawHeaderStr, '附件文件名编码无效');
      const baseName = path.basename(decodedName.trim());
      if (!baseName || /[\r\n\0]/.test(baseName)) throw new HttpError(400, '缺少有效的文件名');
      const ext = path.extname(baseName).replace(/^\./, '').toLowerCase();
      if (!ext || !ALLOWED_FILE_EXTS.has(ext)) {
        throw new HttpError(415, `暂不支持拖入上传此类型文件（.${ext || '未知'}），可改用 Ctrl+C / Ctrl+V 直接粘贴本地路径`);
      }
      const dir = path.join(cfg.stateDir, 'attachments');
      const name = fileAttachmentName(baseName, ext);
      const target = path.join(dir, name);
      const size = await streamToTempAttachment(req, MAX_FILE_ATTACHMENT, '文件', target);
      return send(res, 200, { path: path.resolve(target), name, originalName: baseName, size });
    }
    if (method === 'POST' && pathname === '/api/clipboard/image') {
      try {
        const png = await clipboardImagePng();
        if (!png || png.length === 0) return send(res, 200, { path: null, name: null });
        if (png.length > MAX_ATTACHMENT) throw new HttpError(413, `剪贴板图片过大（上限 ${Math.round(MAX_ATTACHMENT / (1024 * 1024))} MB）`);
        return send(res, 200, saveAttachment('png', png));
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError(500, (e as Error).message);
      }
    }
    let body: Record<string, unknown> = {};
    if (method === 'POST' || method === 'PATCH' || method === 'PUT') {
      if (!(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) throw new HttpError(415, '需要 application/json');
      body = parseJson(await readBody(req, method === 'PUT' ? MAX_FILE_BODY : MAX_BODY));
    }
    if (method === 'GET' && pathname === '/api/mobile/admin/status') return send(res, 200, mobile!.adminStatus());
    if (method === 'POST' && pathname === '/api/mobile/admin/config') return send(res, 200, await mobile!.updateConfig(body));
    if (method === 'POST' && pathname === '/api/mobile/admin/pair/start') return send(res, 200, mobile!.startPairing());
    if (method === 'POST' && pathname === '/api/mobile/admin/pair/approve') return send(res, 200, mobile!.approvePairing(body));
    if (method === 'POST' && pathname === '/api/mobile/admin/pair/cancel') return send(res, 200, mobile!.cancelPairing());
    if (method === 'POST' && pathname === '/api/mobile/admin/devices/revoke-all') return send(res, 200, mobile!.revokeAllDevices());
    if (method === 'POST' && pathname === '/api/mobile/admin/notify/test') return send(res, 200, await mobile!.sendTestNotification());
    const mobDevScope = pathname.match(/^\/api\/mobile\/admin\/devices\/([^/]+)\/scope$/);
    if (method === 'POST' && mobDevScope) return send(res, 200, mobile!.setDeviceScope(safeDecode(mobDevScope[1]), body));
    const mobDev = pathname.match(/^\/api\/mobile\/admin\/devices\/([^/]+)$/);
    if (method === 'DELETE' && mobDev) return send(res, 200, mobile!.revokeDevice(safeDecode(mobDev[1])));

    if (cockpit && pathname.startsWith('/api/cockpit/')) {
      // Desktop /api/cockpit/* mutating endpoints require an explicit allowed Origin header (no missing-Origin bypass).
      if (method !== 'GET' && method !== 'HEAD') {
        if (!origin || !allowed.has(origin)) {
          throw new HttpError(403, '总控台写接口必须携带合法同源 Origin 头');
        }
      }
      if (method === 'GET' && pathname === '/api/cockpit/state') return send(res, 200, cockpit.snapshot());
      if (method === 'GET' && pathname === '/api/cockpit/audit') {
        const limitRaw = new URL(req.url ?? '/', 'http://x').searchParams.get('limit');
        const limit = limitRaw ? Number(limitRaw) : 100;
        return send(res, 200, { entries: cockpit.getAudit(Number.isFinite(limit) ? limit : 100) });
      }
      const runGet = pathname.match(/^\/api\/cockpit\/runs\/([^/]+)$/);
      if (method === 'GET' && runGet) return send(res, 200, cockpit.getRunView(safeDecode(runGet[1])));
      if (method === 'POST' && pathname === '/api/cockpit/reload') return send(res, 200, cockpit.reloadConfig());
      const pluginStart = pathname.match(/^\/api\/cockpit\/plugins\/([^/]+)\/start$/);
      if (method === 'POST' && pluginStart) return send(res, 200, await cockpit.startPlugin(safeDecode(pluginStart[1])));
      const pluginRestart = pathname.match(/^\/api\/cockpit\/plugins\/([^/]+)\/restart$/);
      if (method === 'POST' && pluginRestart) return send(res, 200, await cockpit.restartPlugin(safeDecode(pluginRestart[1])));
      const connRefresh = pathname.match(/^\/api\/cockpit\/connectors\/([^/]+)\/refresh$/);
      if (method === 'POST' && connRefresh) return send(res, 200, await cockpit.refreshConnector(safeDecode(connRefresh[1])));
      const pbTrigger = pathname.match(/^\/api\/cockpit\/playbooks\/([^/]+)\/trigger$/);
      if (method === 'POST' && pbTrigger) {
        const r = cockpit.triggerPlaybook({
          playbookId: safeDecode(pbTrigger[1]),
          body,
          idempotencyKeyHeader: req.headers['idempotency-key'],
          source: 'desktop',
          actorId: 'desktop',
        });
        return send(res, r.statusCode, r.body);
      }
      const pbTriggerBatch = pathname.match(/^\/api\/cockpit\/playbooks\/([^/]+)\/trigger-batch$/);
      if (method === 'POST' && pbTriggerBatch) {
        const r = cockpit.triggerPlaybookBatch({
          playbookId: safeDecode(pbTriggerBatch[1]),
          body,
          idempotencyKeyHeader: req.headers['idempotency-key'],
          source: 'desktop',
          actorId: 'desktop',
        });
        return send(res, r.statusCode, r.body);
      }
      const schedCatchup = pathname.match(/^\/api\/cockpit\/schedules\/([^/]+)\/catchup$/);
      if (method === 'POST' && schedCatchup) {
        const r = cockpit.catchupSchedule({
          scheduleId: safeDecode(schedCatchup[1]),
          body,
          idempotencyKeyHeader: req.headers['idempotency-key'],
          source: 'desktop',
          actorId: 'desktop',
        });
        return send(res, r.statusCode, r.body);
      }
      const schedDismiss = pathname.match(/^\/api\/cockpit\/schedules\/([^/]+)\/dismiss$/);
      if (method === 'POST' && schedDismiss) {
        const r = cockpit.dismissSchedule({
          scheduleId: safeDecode(schedDismiss[1]),
          idempotencyKeyHeader: req.headers['idempotency-key'],
          source: 'desktop',
          actorId: 'desktop',
        });
        return send(res, r.statusCode, r.body);
      }
      const aprDecide = pathname.match(/^\/api\/cockpit\/approvals\/([^/]+)\/decision$/);
      if (method === 'POST' && aprDecide) {
        const r = cockpit.decideApproval({
          approvalId: safeDecode(aprDecide[1]),
          body,
          idempotencyKeyHeader: req.headers['idempotency-key'],
          source: 'desktop',
          actorId: 'desktop',
        });
        return send(res, r.statusCode, r.body);
      }
      const runResolve = pathname.match(/^\/api\/cockpit\/runs\/([^/]+)\/resolve$/);
      if (method === 'POST' && runResolve) {
        const r = cockpit.resolveRun({
          runId: safeDecode(runResolve[1]),
          body,
          idempotencyKeyHeader: req.headers['idempotency-key'],
          actorId: 'desktop',
        });
        return send(res, r.statusCode, r.body);
      }
      const lockRel = pathname.match(/^\/api\/cockpit\/locks\/([^/]+)\/release$/);
      if (method === 'POST' && lockRel) {
        const r = cockpit.releaseLockByHash({
          lockKeyHash: safeDecode(lockRel[1]),
          idempotencyKeyHeader: req.headers['idempotency-key'],
          actorId: 'desktop',
        });
        return send(res, r.statusCode, r.body);
      }
      if (method === 'POST' && pathname === '/api/cockpit/briefing/refresh') {
        const snap = await cockpit.refreshBriefing({
          forceAi: Boolean(body.forceAi),
          refreshData: Boolean(body.refreshData),
          source: 'desktop',
          actorId: 'desktop',
        });
        return send(res, 200, snap);
      }
      if (method === 'POST' && pathname === '/api/cockpit/todos') {
        return send(res, 201, cockpit.addTodo({ body, source: 'desktop', actorId: 'desktop' }));
      }
      const todoMatch = pathname.match(/^\/api\/cockpit\/todos\/([^/]+)$/);
      if (method === 'PATCH' && todoMatch) {
        return send(res, 200, cockpit.updateTodo({ id: safeDecode(todoMatch[1]), body, source: 'desktop', actorId: 'desktop' }));
      }
      if (method === 'DELETE' && todoMatch) {
        return send(res, 200, cockpit.deleteTodo({ id: safeDecode(todoMatch[1]), source: 'desktop', actorId: 'desktop' }));
      }
      const sugAct = pathname.match(/^\/api\/cockpit\/suggestions\/([^/]+)\/action$/);
      if (method === 'POST' && sugAct) {
        return send(res, 200, cockpit.actOnSuggestion({ suggestionId: safeDecode(sugAct[1]), body, source: 'desktop', actorId: 'desktop' }));
      }
      if (method === 'POST' && pathname === '/api/cockpit/ideas') {
        return send(res, 200, await cockpit.captureIdea({ body, source: 'desktop', actorId: 'desktop' }));
      }
      if (method === 'POST' && pathname === '/api/cockpit/groups') {
        const name = typeof body.name === 'string' ? body.name : '';
        return send(res, 201, cockpit.createGroup(name));
      }
      if (method === 'POST' && pathname === '/api/cockpit/groups/reorder') {
        const groupIds = Array.isArray(body.groupIds) ? body.groupIds.filter((x): x is string => typeof x === 'string') : [];
        return send(res, 200, cockpit.reorderGroups(groupIds));
      }
      if (method === 'POST' && pathname === '/api/cockpit/groups/assign') {
        const projectId = typeof body.projectId === 'string' ? body.projectId : '';
        const groupId = typeof body.groupId === 'string' ? body.groupId : '';
        const beforeProjectId = typeof body.beforeProjectId === 'string' ? body.beforeProjectId : undefined;
        const afterProjectId = typeof body.afterProjectId === 'string' ? body.afterProjectId : undefined;
        return send(res, 200, cockpit.assignProjectGroup({ projectId, groupId, beforeProjectId, afterProjectId }));
      }
      const grpMatch = pathname.match(/^\/api\/cockpit\/groups\/([^/]+)$/);
      if (method === 'PATCH' && grpMatch) {
        const name = typeof body.name === 'string' ? body.name : '';
        return send(res, 200, cockpit.renameGroup(safeDecode(grpMatch[1]), name));
      }
      if (method === 'DELETE' && grpMatch) {
        return send(res, 200, cockpit.deleteGroup(safeDecode(grpMatch[1])));
      }
      if (method === 'POST' && pathname === '/api/cockpit/jarvis/probes/run') {
        return send(res, 200, await cockpit.runJarvisProbes());
      }
      if (method === 'POST' && pathname === '/api/cockpit/jarvis/snooze') {
        const id = typeof body.id === 'string' ? body.id : '';
        const mode = body.mode === '4h' ? '4h' : 'tomorrow';
        return send(res, 200, cockpit.snoozeJarvisDecision({ id, mode, source: 'desktop', actorId: 'desktop' }));
      }
      if (method === 'DELETE' && pathname === '/api/cockpit/jarvis/snooze') {
        const id = new URL(req.url ?? '/', 'http://x').searchParams.get('id') || (typeof body.id === 'string' ? body.id : undefined);
        return send(res, 200, cockpit.unsnoozeJarvisDecision({ id, source: 'desktop', actorId: 'desktop' }));
      }
      if (method === 'POST' && pathname === '/api/cockpit/jarvis/launch-site') {
        const projectIds = Array.isArray(body.projectIds)
          ? body.projectIds.filter((x): x is string => typeof x === 'string')
          : typeof body.projectId === 'string'
            ? [body.projectId]
            : [];
        const agent = typeof body.agent === 'string' ? body.agent : undefined;
        const forceOnLowQuota = body.forceOnLowQuota === true;
        const maxConcurrency = typeof body.maxConcurrency === 'number' ? body.maxConcurrency : undefined;
        const out = cockpit.launchJarvisSite({
          projectIds,
          agent,
          forceOnLowQuota,
          maxConcurrency,
          source: 'desktop',
          actorId: 'desktop',
        });
        return send(res, 200, out);
      }
      throw new HttpError(404, '未找到总控台接口');
    }
    if ((method === 'GET' || method === 'HEAD') && pathname === '/api/local-media') {
      const fetchSite = req.headers['sec-fetch-site'];
      const siteVal = Array.isArray(fetchSite) ? fetchSite[0] : fetchSite;
      if (siteVal && siteVal !== 'same-origin' && siteVal !== 'none') {
        throw new HttpError(403, '禁止跨站读取本地媒体');
      }
      const rawRef = req.headers.referer;
      const refVal = Array.isArray(rawRef) ? rawRef[0] : rawRef;
      if (refVal) {
        let refOrigin = '';
        try {
          refOrigin = new URL(refVal).origin;
        } catch {
          throw new HttpError(403, '禁止跨站读取本地媒体');
        }
        if (!allowed.has(refOrigin)) throw new HttpError(403, '禁止跨站读取本地媒体');
      }
      const q = new URL(req.url ?? '/', 'http://x').searchParams;
      sendRawPreview(req, res, openLocalMedia(q.get('path') ?? ''), '[local-media]');
      return;
    }
    if (method === 'GET' && pathname === '/api/health') {
      let liveSessions = 0;
      for (const s of sessions.list()) if (s.status !== 'exited') liveSessions++;
      return send(res, 200, { ok: true, closeAction: store.settings().closeAction, liveSessions });
    }
    if (method === 'GET' && pathname === '/api/state') return send(res, 200, snapshot());
    if (method === 'POST' && pathname === '/api/shutdown' && cfg.onShutdown) {
      send(res, 202, { pid: process.pid });
      return void setImmediate(cfg.onShutdown);
    }
    if (method === 'GET' && pathname === '/api/clipboard/files') {
      try {
        return send(res, 200, { paths: await clipboardFiles() });
      } catch (e) {
        throw new HttpError(500, (e as Error).message);
      }
    }
    if (method === 'POST' && pathname === '/api/clipboard/files') {
      if (typeof body.target === 'string' && !body.projectId) {
        let resolvedPath: string;
        try {
          resolvedPath = resolveOpenTarget(body.target).path;
        } catch (e) {
          if (e instanceof OpenError) throw new HttpError(e.status, e.message);
          throw e;
        }
        try {
          await writeClipboardFiles([resolvedPath]);
          return send(res, 200, { ok: true, path: resolvedPath });
        } catch (e) {
          throw new HttpError(500, (e as Error).message);
        }
      }
      const pid = typeof body.projectId === 'string' ? body.projectId : '';
      const rel = typeof body.path === 'string' ? body.path : '';
      const project = store.getProject(pid);
      if (!project) throw new HttpError(404, '项目不存在');
      const resolved = resolveProjectPath(project.path, rel, { allowRoot: true, preserveSpaces: true });
      if (!fs.existsSync(resolved.absPath)) throw new HttpError(404, `文件或目录不存在：${resolved.relPosix || project.name}`);
      try {
        await writeClipboardFiles([resolved.absPath]);
        return send(res, 200, { ok: true, path: resolved.absPath });
      } catch (e) {
        throw new HttpError(500, (e as Error).message);
      }
    }
    if (method === 'GET' && pathname === '/api/usage') {
      const q = new URL(req.url ?? '/', 'http://x').searchParams;
      const at = (k: string) => {
        const v = q.get(k);
        if (v === null || v === '') return null;
        const n = Number(v);
        if (!Number.isFinite(n)) throw new HttpError(400, `${k} 不是有效的时间`);
        return n;
      };
      const from = at('from');
      const to = at('to');
      const scopeRaw = q.get('scope')?.trim() || '';
      const tzRaw = q.get('tz')?.trim() || '';
      const agent = q.get('agent')?.trim() || null;
      const project = q.get('project')?.trim() || null;
      const account = q.get('account')?.trim() || null;
      if (scopeRaw && scopeRaw !== 'shoal' && scopeRaw !== 'all') {
        throw new HttpError(400, 'scope 参数无效，仅支持 shoal 或 all');
      }
      // Backward-compatible contract: omitting scope defaults to 'shoal' (direct usage.ts report when no extended query params).
      const hasExtended = Boolean(scopeRaw || tzRaw || agent || project || account);
      if (!hasExtended || !cfg.machineUsage) {
        return send(res, 200, cfg.usage.report(from, to));
      }
      const scope = (scopeRaw || 'shoal') as 'shoal' | 'all';
      const payload = await cfg.machineUsage.report({
        from,
        to,
        scope,
        tz: normalizeTimeZone(tzRaw),
        agent,
        project,
        account,
      });
      return send(res, 200, payload);
    }
    if (method === 'GET' && pathname === '/api/usage/heatmap') {
      const q = new URL(req.url ?? '/', 'http://x').searchParams;
      const scopeRaw = q.get('scope')?.trim() || 'all';
      if (scopeRaw !== 'shoal' && scopeRaw !== 'all') {
        throw new HttpError(400, 'scope 参数无效，仅支持 shoal 或 all');
      }
      const daysRaw = q.get('days');
      const days = daysRaw ? Number(daysRaw) : 365;
      if (!Number.isFinite(days) || days < 30 || days > 730) {
        throw new HttpError(400, 'days 参数无效（支持 30–730）');
      }
      const tz = normalizeTimeZone(q.get('tz'));
      const agent = q.get('agent')?.trim() || null;
      const project = q.get('project')?.trim() || null;
      const account = q.get('account')?.trim() || null;
      if (!cfg.machineUsage) {
        return send(res, 200, {
          tz, scope: scopeRaw, fromDay: '', toDay: '', totalDays: 0, activeDays: 0, totalTokens: 0, maxDayTokens: 0, indexVersion: 0, days: [],
        });
      }
      const payload = await cfg.machineUsage.heatmap({ scope: scopeRaw, tz, days, agent, project, account });
      return send(res, 200, payload);
    }
    if (method === 'GET' && pathname === '/api/usage/day') {
      const q = new URL(req.url ?? '/', 'http://x').searchParams;
      const day = q.get('day')?.trim() || '';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
        throw new HttpError(400, 'day 参数无效，须为 YYYY-MM-DD');
      }
      const scopeRaw = q.get('scope')?.trim() || 'all';
      if (scopeRaw !== 'shoal' && scopeRaw !== 'all') {
        throw new HttpError(400, 'scope 参数无效，仅支持 shoal 或 all');
      }
      const page = q.get('page') ? Number(q.get('page')) : 1;
      const pageSize = q.get('pageSize') ? Number(q.get('pageSize')) : 25;
      if (!Number.isFinite(page) || page < 1 || !Number.isFinite(pageSize) || pageSize < 1 || pageSize > 100) {
        throw new HttpError(400, '分页参数无效');
      }
      const tz = normalizeTimeZone(q.get('tz'));
      const agent = q.get('agent')?.trim() || null;
      const project = q.get('project')?.trim() || null;
      const account = q.get('account')?.trim() || null;
      if (!cfg.machineUsage) {
        return send(res, 200, {
          day, tz, scope: scopeRaw,
          total: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, requests: 0 },
          costUsd: null, pricedTokens: 0, sessionCount: 0, page, pageSize, hasMore: false, hours: [], sessions: [],
        });
      }
      const payload = await cfg.machineUsage.day({ day, scope: scopeRaw, tz, agent, project, account, page, pageSize });
      return send(res, 200, payload);
    }
    if (method === 'POST' && pathname === '/api/usage/rescan') {
      const b = (body ?? {}) as { mode?: string; confirm?: string };
      const mode = b.mode === 'rebuild_from_disk' ? 'rebuild_from_disk' : 'verify';
      if (mode === 'rebuild_from_disk' && b.confirm !== 'REBUILD_FROM_DISK') {
        throw new HttpError(400, 'rebuild_from_disk 会丢弃已删除源文件的外部历史，须显式传入 confirm: "REBUILD_FROM_DISK"');
      }
      cfg.usage.scan();
      if (!cfg.machineUsage) {
        return send(res, 200, { ok: true, mode, indexing: null });
      }
      const indexing = await cfg.machineUsage.rescan(mode);
      return send(res, 200, { ok: true, mode, indexing });
    }
    if (method === 'GET' && pathname === '/api/usage/audit') {
      const q = new URL(req.url ?? '/', 'http://x').searchParams;
      const daysRaw = q.get('days');
      const days = daysRaw && daysRaw !== 'all' ? Number(daysRaw) : null;
      if (days !== null && (!Number.isFinite(days) || days <= 0 || days > 3650)) {
        throw new HttpError(400, 'days 参数无效');
      }
      const projectId = q.get('projectId')?.trim() || null;
      const projectName = projectId ? (store.getProject(projectId)?.name ?? null) : null;
      const agentRaw = q.get('agent')?.trim() || null;
      const agent = agentRaw ? (agentRaw as AgentKind) : null;
      const limit = q.get('limit') ? Number(q.get('limit')) : 25;
      const offset = q.get('offset') ? Number(q.get('offset')) : 0;
      const refresh = q.get('refresh') === '1' || q.get('refresh') === 'true';
      const queryOpts = { days, projectId, projectName, agent, limit: Number.isFinite(limit) ? limit : 25, offset: Number.isFinite(offset) ? offset : 0 };
      const payload = refresh ? await usageAudit.queryAsync({ ...queryOpts, maxRefresh: 80 }) : usageAudit.query(queryOpts);
      return send(res, 200, payload);
    }
    if (method === 'POST' && pathname === '/api/usage/audit/status') {
      const b = body as Partial<SetAuditActionBody>;
      const sig = typeof b.signature === 'string' ? b.signature.trim() : '';
      const status = b.status;
      if (!sig) throw new HttpError(400, '缺少 signature');
      if (status !== 'open' && status !== 'dispatched' && status !== 'resolved' && status !== 'ignored') {
        throw new HttpError(400, 'status 无效');
      }
      const action = usageAudit.setAction({
        signature: sig,
        status,
        ...(typeof b.taskId === 'string' && b.taskId.trim() ? { taskId: b.taskId.trim() } : {}),
        ...(typeof b.note === 'string' && b.note.trim() ? { note: b.note.trim().slice(0, 300) } : {}),
      });
      return send(res, 200, { action });
    }
    const usageTaskContentMatch = method === 'GET' ? pathname.match(/^\/api\/usage\/tasks\/([^/]+)\/content$/) : null;
    if (usageTaskContentMatch) {
      const taskId = safeDecode(usageTaskContentMatch[1], '任务 ID 编码无效');
      const q = new URL(req.url ?? '/', 'http://x').searchParams;
      const ref = q.get('ref') ?? '';
      if (!ref) throw new HttpError(400, '缺少 ref 参数');
      const at = (k: string) => {
        const v = q.get(k);
        if (v === null || v === '') return null;
        const n = Number(v);
        if (!Number.isFinite(n)) throw new HttpError(400, `${k} 不是有效的时间`);
        return n;
      };
      const parseNonNeg = (k: string, def: number) => {
        const v = q.get(k);
        if (v === null || v === '') return def;
        const n = Number(v);
        if (!Number.isInteger(n) || n < 0) throw new HttpError(400, `${k} 参数无效`);
        return n;
      };
      const offset = parseNonNeg('offset', 0);
      const limit = parseNonNeg('limit', 512_000);
      if (limit <= 0) throw new HttpError(400, 'limit 必须大于 0');
      const payload = usageDetail.getContent(taskId, ref, at('from'), at('to'), offset, limit);
      if (!payload) throw new HttpError(404, '未找到对应的提示词或输出内容');
      return send(res, 200, payload);
    }
    const usageTaskMatch = method === 'GET' ? pathname.match(/^\/api\/usage\/tasks\/([^/]+)$/) : null;
    if (usageTaskMatch) {
      const taskId = safeDecode(usageTaskMatch[1], '任务 ID 编码无效');
      const q = new URL(req.url ?? '/', 'http://x').searchParams;
      const at = (k: string) => {
        const v = q.get(k);
        if (v === null || v === '') return null;
        const n = Number(v);
        if (!Number.isFinite(n)) throw new HttpError(400, `${k} 不是有效的时间`);
        return n;
      };
      const detail = usageDetail.getDetail(taskId, at('from'), at('to'));
      if (!detail) throw new HttpError(404, '未找到该任务的用量记录');
      return send(res, 200, detail);
    }
    if (method === 'POST' && pathname === '/api/quota/refresh') {
      refreshCodexQuota(true);
      refreshAgyImageQuota();
      refreshTelemetry(true);
      return send(res, 200, { quota: quota.all(), context: currentContexts() });
    }
    if (method === 'POST' && pathname === '/api/open') return send(res, 200, openTarget(body));
    const bgOpen = method === 'POST' ? /^\/api\/sessions\/([^/]+)\/bgtasks\/([^/]+)\/open$/.exec(pathname) : null;
    if (bgOpen) {
      const sid = safeDecode(bgOpen[1]);
      const bgId = safeDecode(bgOpen[2]);
      const validated = streamWatcher.resolveBgOutputFile(sid, bgId);
      if (!validated) throw new HttpError(404, '后台脚本输出日志不存在或不属于当前会话');
      const action = openAction({ path: validated }, false, findEditor(), process.platform, 'default');
      runOpen(action);
      return send(res, 200, { action: action.kind, path: validated });
    }
    if (method === 'GET' && pathname === '/api/clis') return send(res, 200, getCachedCliScan(store.settings()));
    if (method === 'POST' && pathname === '/api/clis/scan') {
      const scanned = await scanCliTools(store.settings());
      broadcast({ t: 'clis', agents: scanned.agents, cliTools: scanned.cliTools });
      refreshCodexQuota(true);
      return send(res, 200, scanned);
    }
    if (method === 'POST' && pathname === '/api/settings') {
      if (body.aiTitles !== undefined && typeof body.aiTitles !== 'boolean') throw new HttpError(400, '设置值无效');
      if (body.closeAction !== undefined && body.closeAction !== 'tray' && body.closeAction !== 'quit') throw new HttpError(400, '设置值无效');
      if (body.autoDelegate !== undefined && typeof body.autoDelegate !== 'boolean') throw new HttpError(400, '设置值无效');
      if (body.richOutputHints !== undefined && typeof body.richOutputHints !== 'boolean') throw new HttpError(400, '设置值无效');
      if (body.showCockpit !== undefined && body.showCockpit !== null && typeof body.showCockpit !== 'boolean') {
        throw new HttpError(400, '设置值无效');
      }
      if (body.delegationRules !== undefined && body.delegationRules !== null) {
        if (typeof body.delegationRules !== 'string') throw new HttpError(400, '设置值无效');
        if ([...body.delegationRules].length > DELEGATION_RULES_MAX) throw new HttpError(400, `分工规则过长（上限 ${DELEGATION_RULES_MAX} 字）`);
      }
      if (body.agyModel !== undefined && (typeof body.agyModel !== 'string' || !isValidAgyModel(body.agyModel))) {
        throw new HttpError(400, '设置值无效');
      }
      let nextCliPrefsPatch: ReturnType<typeof validateCliPrefsPatch> | undefined;
      let nextCustomClis: ReturnType<typeof validateCustomClis> | undefined;
      try {
        if (body.cliPrefs !== undefined && body.cliPrefs !== null) {
          nextCliPrefsPatch = validateCliPrefsPatch(body.cliPrefs);
        }
        if (body.customClis !== undefined && body.customClis !== null) {
          nextCustomClis = validateCustomClis(body.customClis);
        }
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
      const settings: Settings = {
        ...store.settings(),
        ...(typeof body.aiTitles === 'boolean' ? { aiTitles: body.aiTitles } : {}),
        ...(body.closeAction === 'tray' || body.closeAction === 'quit' ? { closeAction: body.closeAction } : {}),
        ...(typeof body.autoDelegate === 'boolean' ? { autoDelegate: body.autoDelegate } : {}),
        ...(typeof body.richOutputHints === 'boolean' ? { richOutputHints: body.richOutputHints } : {}),
        ...(typeof body.showCockpit === 'boolean' ? { showCockpit: body.showCockpit } : {}),
      };
      if (body.showCockpit === null) delete settings.showCockpit;
      if (typeof body.delegationRules === 'string') settings.delegationRules = body.delegationRules;
      else if (body.delegationRules === null) delete settings.delegationRules;
      if (typeof body.agyModel === 'string') {
        if (body.agyModel) settings.agyModel = body.agyModel;
        else delete settings.agyModel;
      }
      let clisChanged = false;
      if (body.cliPrefs === null) {
        delete settings.cliPrefs;
        clisChanged = true;
      } else if (nextCliPrefsPatch) {
        const merged = { ...(settings.cliPrefs ?? {}) };
        for (const [k, pref] of Object.entries(nextCliPrefsPatch)) {
          merged[k] = { ...(merged[k] ?? {}), ...pref };
        }
        settings.cliPrefs = merged;
        clisChanged = true;
      }
      if (body.customClis === null) {
        delete settings.customClis;
        clisChanged = true;
      } else if (nextCustomClis !== undefined) {
        if (nextCustomClis.length > 0) settings.customClis = nextCustomClis;
        else delete settings.customClis;
        // Clean up prefs for deleted custom CLIs? Keep or prune only non-builtin missing ids safely.
        clisChanged = true;
      }
      store.setSettings(settings);
      broadcast({ t: 'settings', settings });
      if (clisChanged) {
        const cliTools = currentCliTools();
        broadcast({ t: 'clis', agents: enabledAgentsFrom(settings, cliTools), cliTools });
        refreshCodexQuota(true);
      }
      return send(res, 200, settings);
    }
    if (method === 'GET' && pathname === '/api/agy/optimize') return send(res, 200, getAgyOptimizeStatus());
    if (method === 'POST' && pathname === '/api/agy/optimize') {
      try {
        return send(res, 200, applyAgyOptimization());
      } catch (e) {
        if (e instanceof AgyOptimizeError) throw new HttpError(e.status, e.message);
        throw e;
      }
    }
    if (method === 'GET' && pathname === '/api/pi/optimize') return send(res, 200, getPiOptimizeStatus());
    if (method === 'POST' && pathname === '/api/pi/optimize') {
      try {
        return send(res, 200, applyPiOptimize());
      } catch (e) {
        if (e instanceof PiOptimizeError) throw new HttpError(e.status, e.message);
        throw e;
      }
    }
    if (method === 'POST' && pathname === '/api/projects') return send(res, 200, createProject(body));
    if (method === 'POST' && pathname === '/api/tasks') return send(res, 200, createTask(body));
    // ---- Multi-Agent Group Chat Hall (Roles & Rooms) ----
    if (method === 'GET' && pathname === '/api/cli/models') {
      const q = new URL(req.url ?? '/', 'http://x').searchParams;
      const targetAgent = (q.get('agent') || '').trim();
      if (!targetAgent) throw new HttpError(400, '缺少 agent 参数');
      const refresh = q.get('refresh') === '1';
      return send(res, 200, await discoverCliModels(targetAgent, { refresh }));
    }
    if (method === 'GET' && pathname === '/api/roles') return send(res, 200, { roles: rooms.listRoles() });
    if (method === 'POST' && pathname === '/api/roles') return send(res, 200, rooms.createRole(body as unknown as CreateRoleBody));
    if (method === 'POST' && pathname === '/api/roles/reset') return send(res, 200, { roles: rooms.resetDefaultRoles() });
    const roleMatch = pathname.match(/^\/api\/roles\/([^/]+)$/);
    if (roleMatch) {
      const roleId = safeDecode(roleMatch[1]);
      if (method === 'PATCH' || method === 'PUT') return send(res, 200, rooms.updateRole(roleId, body as unknown as UpdateRoleBody));
      if (method === 'DELETE') { rooms.deleteRole(roleId); return send(res, 200, { ok: true }); }
    }
    if (method === 'GET' && pathname === '/api/rooms') return send(res, 200, { rooms: rooms.listRooms() });
    if (method === 'POST' && pathname === '/api/rooms') return send(res, 200, rooms.createRoom(body as unknown as CreateRoomBody));
    const roomMatch = pathname.match(/^\/api\/rooms\/([^/]+)$/);
    if (roomMatch) {
      const roomId = safeDecode(roomMatch[1]);
      if (method === 'GET') return send(res, 200, rooms.getRoom(roomId));
      if (method === 'PATCH') return send(res, 200, rooms.updateRoom(roomId, body as unknown as UpdateRoomBody));
      if (method === 'DELETE') { rooms.deleteRoom(roomId); return send(res, 200, { ok: true }); }
    }
    const roomSub = pathname.match(/^\/api\/rooms\/([^/]+)\/(messages|trigger|pause|resume|release-lock|diagnostics|compact)$/);
    if (roomSub) {
      const roomId = safeDecode(roomSub[1]);
      const action = roomSub[2];
      if (action === 'messages' && method === 'GET') return send(res, 200, rooms.getRoomHistory(roomId));
      if (action === 'messages' && method === 'POST') {
        const msgBody = body as unknown as SendRoomMessageBody;
        const files = [
          ...resolveAttachments(msgBody.attachments, { allowGeneral: true }),
          ...resolveLocalFilePaths(msgBody.localFiles),
        ];
        return send(res, 200, rooms.sendHumanMessage(roomId, msgBody, files));
      }
      if (action === 'trigger' && method === 'POST') return send(res, 200, rooms.triggerRoleManually(roomId, body as unknown as TriggerRoomRoleBody));
      if (action === 'pause' && method === 'POST') return send(res, 200, rooms.pauseRoom(roomId));
      if (action === 'resume' && method === 'POST') return send(res, 200, rooms.resumeRoom(roomId));
      if (action === 'release-lock' && method === 'POST') return send(res, 200, rooms.releaseWriteLock(roomId));
      if (action === 'diagnostics' && method === 'GET') return send(res, 200, rooms.getDiagnostics(roomId));
      if (action === 'compact' && method === 'POST') return send(res, 200, await rooms.compactRoom(roomId, body as unknown as CompactRoomBody));
    }
    const roomMemberSub = pathname.match(/^\/api\/rooms\/([^/]+)\/members\/([^/]+)\/(compact|reset|stop)$/);
    if (roomMemberSub && method === 'POST') {
      const roomId = safeDecode(roomMemberSub[1]);
      const roleId = safeDecode(roomMemberSub[2]);
      const action = roomMemberSub[3];
      if (action === 'compact') return send(res, 200, rooms.compactMember(roomId, roleId));
      if (action === 'reset') return send(res, 200, await rooms.resetMemberContext(roomId, roleId));
      if (action === 'stop') return send(res, 200, rooms.stopMember(roomId, roleId));
    }
    if (method === 'POST' && pathname === '/api/sessions/resume-interrupted') return send(res, 200, resumeInterrupted(body));
    if (method === 'POST' && pathname === '/api/sessions/dismiss-interrupted') return send(res, 200, dismissInterrupted());
    if (method === 'GET' && pathname === '/api/tasks/search') {
      const sp = new URL(req.url ?? '/', 'http://x').searchParams;
      const q = sp.get('q') ?? '';
      const rawScope = sp.get('scope');
      const scope = rawScope === 'active' || rawScope === 'archived' ? rawScope : 'all';
      const projectId = sp.get('projectId')?.trim() || undefined;
      const agent = sp.get('agent')?.trim() || undefined;
      const rawKind = sp.get('kind');
      const kind = rawKind === 'main' || rawKind === 'delegated' ? rawKind : 'all';
      const ac = new AbortController();
      const onAbort = () => ac.abort();
      req.once('close', onAbort);
      try {
        return send(res, 200, await taskSearcher.search(q, {
          scope,
          projectId,
          agent,
          kind,
          includeLocalPaths: true,
          signal: ac.signal,
        }));
      } finally {
        req.off('close', onAbort);
      }
    }
    const pas = pathname.match(/^\/api\/projects\/([^/]+)\/archive-stopped$/);
    if (method === 'POST' && pas) return send(res, 200, archiveStoppedTasks(safeDecode(pas[1])));
    const st = pathname.match(/^\/api\/tasks\/([^/]+)\/stream$/);
    if (method === 'GET' && st) {
      const task = store.getTask(safeDecode(st[1]));
      if (!task) throw new HttpError(404, '任务不存在');
      const session = task.sessionId ? sessions.list().find(s => s.id === task.sessionId) : undefined;
      return send(res, 200, await streamWatcher.snapshotFor(task, session));
    }
    const sc = pathname.match(/^\/api\/tasks\/([^/]+)\/slash-commands$/);
    if (method === 'GET' && sc) {
      const task = store.getTask(safeDecode(sc[1]));
      if (!task) throw new HttpError(404, '任务不存在');
      const project = store.getProject(task.projectId);
      const session = task.sessionId ? sessions.list().find(s => s.id === task.sessionId) : undefined;
      const agent = session?.agent ?? task.agent;
      return send(res, 200, getSlashCommands(agent, project?.path));
    }
    const sx = pathname.match(/^\/api\/tasks\/([^/]+)\/slash$/);
    if (method === 'POST' && sx) {
      const task = store.getTask(safeDecode(sx[1]));
      if (!task) throw new HttpError(404, '任务不存在');
      const sb = body as Partial<SlashExecuteBody>;
      const cmd = typeof sb.command === 'string' ? sb.command.trim() : '';
      if (!isSingleLineSlashCommand(cmd)) throw new HttpError(400, '斜杠命令格式无效');
      if (typeof sb.expectedSessionId === 'string' && sb.expectedSessionId && task.sessionId && sb.expectedSessionId !== task.sessionId) {
        throw new HttpError(409, '会话已切换，请刷新后重试', 'session-changed');
      }
      const session = task.sessionId ? sessions.list().find(s => s.id === task.sessionId) : undefined;
      if (!session || session.status === 'exited') throw new HttpError(409, '当前会话已退出，请先续接或新开会话');
      const lockCheck = rooms.checkTerminalInputLock(session.id);
      if (!lockCheck.allowed) throw new HttpError(409, lockCheck.reason ?? '当前写锁不可用');
      if (session.status === 'working' || session.blocked) {
        throw new HttpError(409, '智能体正在执行或等待确认，请等待本轮结束后再执行该斜杠命令', 'busy');
      }
      const draftAction = sb.draftAction === 'ignore' ? 'ignore' : 'guard';
      const draftSeq = typeof sb.draftSeq === 'number' && Number.isInteger(sb.draftSeq) && sb.draftSeq >= 0
        ? sb.draftSeq
        : undefined;
      if (session.hasTerminalDraft && !(draftAction === 'ignore' && draftSeq !== undefined && draftSeq === session.terminalDraftSeq)) {
        throw new HttpError(409, '终端输入框中仍有未发送内容，请先处理后再执行斜杠命令', 'terminal-draft');
      }
      const ok = sessions.enqueue(session.id, cmd, { immediate: true, silent: true, draftAction, draftSeq });
      if (!ok) throw new HttpError(409, '无法向终端发送斜杠命令，请检查会话状态');
      const result: SlashExecuteResult = { ok: true, command: cmd };
      return send(res, 200, result);
    }
    const pa = pathname.match(/^\/api\/tasks\/([^/]+)\/prompt-answer$/);
    if (method === 'POST' && pa) {
      const taskId = safeDecode(pa[1]);
      const task = store.getTask(taskId);
      if (!task) throw new HttpError(404, '任务不存在');
      const sessionId = task.sessionId;
      if (!sessionId) throw new HttpError(409, '已在别处处理', 'stale');
      const { fingerprint, data, waitSeq } = body;
      if (typeof fingerprint !== 'string' || typeof data !== 'string') throw new HttpError(400, '缺少 fingerprint 或 data');
      const read = async () => {
        const w = sessions.promptWait(sessionId);
        if (!w) return null;
        const view = await readPrompt(w.info, w.waitSeq, w.replay, t => t);
        return view ? { view, waitSeq: w.waitSeq, outSeq: w.outSeq } : null;
      };
      const prev = desktopPromptLocks.get(sessionId) ?? Promise.resolve();
      const run = prev.catch(() => {}).then(async () => {
        for (let attempt = 0; attempt < 3; attempt++) {
          const r = await read();
          if (!r || r.view.fingerprint !== fingerprint) {
            if (r && r.waitSeq === waitSeq && sessions.promptWait(sessionId)?.waitSeq === waitSeq) {
              throw new HttpError(409, '画面已变化，请看清后重新确认', 'changed');
            }
            throw new HttpError(409, '已在别处处理', 'stale');
          }
          if (!r.view.keys.some(k => k.data === data)) throw new HttpError(400, '这个按键不在当前提示的选项里');
          if (store.getTask(taskId)?.sessionId !== sessionId) throw new HttpError(409, '已在别处处理', 'stale');
          const lockCheck = rooms.checkTerminalInputLock(sessionId);
          if (!lockCheck.allowed) throw new HttpError(409, lockCheck.reason ?? '当前写锁不可用');
          const answered = sessions.answerPrompt(sessionId, r.waitSeq, r.outSeq, data);
          if (answered === 'ok') return;
          if (answered === 'stale') throw new HttpError(409, '已在别处处理', 'stale');
        }
        throw new HttpError(409, '终端正在刷新，请稍后重试', 'redrawing');
      });
      desktopPromptLocks.set(sessionId, run);
      try {
        await run;
      } finally {
        if (desktopPromptLocks.get(sessionId) === run) desktopPromptLocks.delete(sessionId);
      }
      return send(res, 200, { ok: true });
    }
    const r = pathname.match(/^\/api\/tasks\/([^/]+)\/resume$/);
    if (method === 'POST' && r) return send(res, 200, resumeTask(safeDecode(r[1]), body));
    const sw = pathname.match(/^\/api\/tasks\/([^/]+)\/switch$/);
    if (method === 'POST' && sw) return send(res, 200, await switchAgent(safeDecode(sw[1]), body));
    const rv = pathname.match(/^\/api\/tasks\/([^/]+)\/review$/);
    if (method === 'POST' && rv) return send(res, 200, collab.reviewTask(safeDecode(rv[1]), body as unknown as Parameters<typeof collab.reviewTask>[1]));
    const rl = pathname.match(/^\/api\/tasks\/([^/]+)\/relay$/);
    if (method === 'POST' && rl) return send(res, 200, relayTask(safeDecode(rl[1]), body));
    const cp = pathname.match(/^\/api\/tasks\/([^/]+)\/checkpoint$/);
    if (method === 'POST' && cp) return send(res, 200, saveCheckpoint(safeDecode(cp[1]), (body as Partial<CheckpointBody>).note));
    const fw = pathname.match(/^\/api\/cards\/([^/]+)\/forward$/);
    if (method === 'POST' && fw) return send(res, 200, forward(safeDecode(fw[1]), body));
    const act = pathname.match(/^\/api\/tasks\/([^/]+)\/(approve|archive|unarchive|feedback)$/);
    if (method === 'POST' && act) {
      if (act[2] === 'feedback') {
        return send(res, 200, feedback(safeDecode(act[1]), body, { allowImmediate: true, allowLocalPaths: true, allowGeneralAttachments: true, allowDraftIgnore: true }));
      }
      const task = store.getTask(safeDecode(act[1]));
      if (!task) throw new HttpError(404, '任务不存在');
      if (act[2] === 'archive') return send(res, 200, archiveTask(task.id));
      if (act[2] === 'approve' && typeof body.phaseSince === 'number') {
        if (task.phase !== 'review' || body.phaseSince !== task.phaseSince) {
          throw new HttpError(409, '该任务状态已变化，请刷新后再操作');
        }
      }
      let base = task;
      if (act[2] === 'unarchive' && task.delegation) {
        const { outcome: _o, settledAt: _s, ...open } = task.delegation;
        base = { ...task, delegation: open };
      }
      const moved = setPhase(base, act[2] === 'approve' ? 'approved' : 'active');
      return send(res, 200, moved);
    }
    const m = pathname.match(/^\/api\/tasks\/([^/]+)$/);
    if (method === 'PATCH' && m) return send(res, 200, renameTask(safeDecode(m[1]), body));
    if (method === 'DELETE' && m) {
      const task = store.getTask(safeDecode(m[1]));
      if (!task) throw new HttpError(404, '任务不存在');
      if (task.roomId) throw new HttpError(409, '群聊大厅成员任务请通过删除或调整群聊成员管理');
      cfg.usage.scan(); // records which task its sessions belonged to before they are dropped
      cancelChildrenOf(new Set([task.id]));
      if (task.delegation) collab.onChildSettled(task);
      if (task.sessionId) {
        collab.clearSessionState(task.sessionId);
        activity.onRemove(task.sessionId);
        streamWatcher.onRemoveSession(task.sessionId);
        sessions.remove(task.sessionId);
      }
      store.removeTask(task.id);
      collab.removeTaskSnapshot(task.projectId, task.id);
      taskSearcher.notifyTaskChanged();
      broadcast({ t: 'task-removed', id: task.id });
      return send(res, 200, { ok: true });
    }
    const pw = pathname.match(/^\/api\/projects\/([^/]+)\/(changes|diff|tree|files|ignored-files|file|raw|discard)$/);
    if (pw) {
      const project = store.getProject(safeDecode(pw[1]));
      if (!project) throw new HttpError(404, '项目不存在');
      const sub = pw[2];
      const q = new URL(req.url ?? '/', 'http://x').searchParams;
      if (method === 'GET' && sub === 'changes') {
        const changes = await listChanges(project.path);
        await syncGitFromChanges(project.id, project.path, changes.git);
        return send(res, 200, changes);
      }
      if (method === 'GET' && sub === 'diff') return send(res, 200, await readDiff(project.path, q.get('path') ?? ''));
      if (method === 'GET' && sub === 'tree') return send(res, 200, await listTree(project.path, q.get('path') ?? ''));
      if (method === 'GET' && sub === 'files') {
        refreshIgnoredIndex(project.path); // the finder just opened: re-index gitignored files while the user types
        return send(res, 200, await listAllFiles(project.path));
      }
      if (method === 'GET' && sub === 'ignored-files') return send(res, 200, await searchIgnoredFiles(project.path, q.get('q') ?? ''));
      if (method === 'GET' && sub === 'file') return send(res, 200, readFileEntry(project.path, q.get('path') ?? '', q.get('stat') === '1'));
      if (method === 'GET' && sub === 'raw') {
        sendRawPreview(req, res, openRawPreview(project.path, q.get('path') ?? ''), '[raw]');
        return;
      }
      if (method === 'PUT' && sub === 'file') {
        const saved = writeFileEntry(project.path, body);
        void refreshGit(project.id);
        return send(res, 200, saved);
      }
      if (method === 'POST' && sub === 'discard') {
        await discardFile(project.path, typeof body.path === 'string' ? body.path : '');
        await refreshGit(project.id);
        return send(res, 200, { ok: true });
      }
      throw new HttpError(405, '请求方法不支持');
    }
    const pfs = pathname.match(/^\/api\/projects\/([^/]+)\/fs\/(create|rename|delete|paste)$/);
    if (pfs) {
      if (method !== 'POST') throw new HttpError(405, '请求方法不支持');
      const project = store.getProject(safeDecode(pfs[1]));
      if (!project) throw new HttpError(404, '项目不存在');
      const op = pfs[2];
      if (op === 'create') {
        const created = createFsEntry(project.path, body);
        void refreshGit(project.id);
        return send(res, 200, created);
      }
      if (op === 'rename') {
        const renamed = renameFsEntry(project.path, body);
        void refreshGit(project.id);
        return send(res, 200, renamed);
      }
      if (op === 'delete') {
        const deleted = deleteFsEntry(project.path, body);
        void refreshGit(project.id);
        return send(res, 200, deleted);
      }
      const pasted = await pasteFsEntries(project.path, body, (srcId) => store.getProject(srcId)?.path ?? null);
      void refreshGit(project.id);
      if (typeof body.sourceProjectId === 'string' && body.sourceProjectId !== project.id && body.mode === 'cut') {
        void refreshGit(body.sourceProjectId);
      }
      return send(res, 200, pasted);
    }
    const pm = pathname.match(/^\/api\/projects\/([^/]+)$/);
    if (method === 'PATCH' && pm) return send(res, 200, updateProject(safeDecode(pm[1]), body));
    if (method === 'DELETE' && pm) {
      const project = store.getProject(safeDecode(pm[1]));
      if (!project) throw new HttpError(404, '项目不存在');
      cfg.usage.scan(); // records which project / task its sessions belonged to before they are dropped
      const mine = store.tasks().filter(t => t.projectId === project.id);
      for (const t of mine) {
        if (t.sessionId) {
          collab.clearSessionState(t.sessionId);
          activity.onRemove(t.sessionId);
          streamWatcher.onRemoveSession(t.sessionId);
          sessions.remove(t.sessionId);
        }
      }
      rooms.cleanupProjectRooms(project.id);
      store.removeProject(project.id);
      collab.removeProjectCollab(project.id);
      gitMap.delete(project.id);
      invalidateProjectGitCache(project.path, { drop: true });
      for (const t of mine) broadcast({ t: 'task-removed', id: t.id });
      broadcast({ t: 'project-removed', id: project.id });
      return send(res, 200, { ok: true });
    }
    if (method === 'GET' && pathname === '/api/dirs') return send(res, 200, listDirs(new URL(req.url ?? '/', 'http://x').searchParams));
    throw new HttpError(404, '未找到接口');
  }

  const QUOTA_STALE_MS = 30 * 60_000;
  function buildPeerQuota(now = Date.now()): PeerQuotaResult {
    const raw = quota.all();
    const agents: Partial<Record<AgentKind, PeerQuotaAgent>> = {};
    for (const [agent, info] of Object.entries(raw)) {
      if (!info) continue;
      const windows: PeerQuotaWindow[] = info.windows.map(w => ({
        ...w,
        expired: w.resetsAt <= now,
        remainingPercent: Math.max(0, Math.round((100 - w.usedPercent) * 100) / 100),
      }));
      agents[agent as AgentKind] = {
        at: info.at,
        stale: now - info.at > QUOTA_STALE_MS,
        ...(info.plan ? { plan: info.plan } : {}),
        ...(info.source ? { source: info.source } : {}),
        windows,
      };
    }

    const agyInfo = agents.agy;
    const pool3p = agyInfo?.windows.filter(w => w.pool === '3p') ?? [];
    const poolClaude = agyInfo?.windows.filter(w => w.pool === 'claude') ?? [];
    const poolName: '3p' | 'claude' | null = pool3p.length ? '3p' : poolClaude.length ? 'claude' : null;
    const poolWindows = pool3p.length ? pool3p : poolClaude;
    const active = poolWindows.filter(w => !w.expired);

    let agyClaude: PeerQuotaResult['agyClaude'];
    if (!agyInfo || !poolWindows.length) {
      agyClaude = {
        status: 'unknown',
        recommended: 'try_agy_claude',
        reason: '暂无 agy 3p 池额度样本，可先尝试 agy-Claude；若实测限流再降级 Claude Code',
        pool: poolName,
        at: agyInfo?.at ?? null,
        stale: true,
        windows: [],
      };
    } else if (!active.length) {
      agyClaude = {
        status: 'unknown',
        recommended: 'try_agy_claude',
        reason: `agy ${poolName} 池样本窗口已过重置点，可先尝试 agy-Claude（切勿拿已过期 100% 误判耗尽）`,
        pool: poolName,
        at: agyInfo.at,
        stale: true,
        windows: poolWindows,
      };
    } else {
      const hit = active.find(w => {
        const isShort = (w.windowMinutes !== undefined && w.windowMinutes <= 360) || /^5h$/i.test(w.label);
        return isShort ? w.usedPercent >= 90 : w.usedPercent >= 95;
      });
      if (hit) {
        const isShort = (hit.windowMinutes !== undefined && hit.windowMinutes <= 360) || /^5h$/i.test(hit.label);
        const cap = isShort ? 90 : 95;
        agyClaude = {
          status: 'insufficient',
          recommended: 'fallback_claude_code',
          reason: `agy ${poolName} 池 ${hit.label} 已用 ${hit.usedPercent}%（≥${cap}%），建议降级 Claude Code`,
          pool: poolName,
          at: agyInfo.at,
          stale: agyInfo.stale,
          windows: poolWindows,
        };
      } else {
        const summary = active.map(w => `${w.label} ${w.usedPercent}%`).join(' / ');
        agyClaude = {
          status: 'available',
          recommended: 'use_agy_claude',
          reason: `agy ${poolName} 池余量充足（${summary}）${agyInfo.stale ? '（样本偏旧，如实测限流再降级）' : ''}`,
          pool: poolName,
          at: agyInfo.at,
          stale: agyInfo.stale,
          windows: poolWindows,
        };
      }
    }

    return { now, agents, agyClaude };
  }

  async function handlePeer(req: http.IncomingMessage, res: http.ServerResponse, pathname: string) {
    if (req.headers.origin !== undefined) throw new HttpError(403, 'CLI 内部协作接口禁止跨源浏览器访问');
    const rawAuth = req.headers.authorization ?? '';
    const bearer = rawAuth.startsWith('Bearer ') ? rawAuth.slice(7).trim() : '';
    const caller = sessions.resolvePeerToken(bearer);
    if (!caller) throw new HttpError(401, '无效或已过期的协作会话令牌');
    if (!isDeepAgent(caller.session.agent)) throw new HttpError(403, '仅深度适配 CLI 可调用协作接口');
    if (caller.subagentWait) throw new HttpError(403, 'Antigravity 子代理等待期间禁止发起对外协作请求');
    const claimedSessionId = typeof req.headers['x-shoal-session-id'] === 'string' ? req.headers['x-shoal-session-id'].trim() : '';
    if (claimedSessionId && claimedSessionId !== caller.session.id) {
      throw new HttpError(403, '协作令牌与当前会话不匹配');
    }

    const method = req.method ?? 'GET';
    if (method === 'GET' && pathname === '/api/peer/peers') {
      return send(res, 200, collab.listPeers(caller.session.id));
    }
    if (method === 'GET' && pathname === '/api/peer/quota') {
      refreshAgyImageQuota();
      return send(res, 200, buildPeerQuota());
    }
    if (method === 'GET' && pathname === '/api/peer/audit') {
      const callerTask = store.getTask(caller.session.taskId);
      const callerProject = callerTask ? store.getProject(callerTask.projectId) : undefined;
      if (!callerTask || !callerProject) throw new HttpError(403, '无法确认当前会话所属项目');
      const q = new URL(req.url ?? '/', 'http://x').searchParams;
      const reqProject = q.get('projectId')?.trim();
      if (reqProject && reqProject !== callerProject.id) {
        throw new HttpError(403, '会话令牌仅允许查询当前所属项目的脱敏审计摘要');
      }
      const daysRaw = q.get('days');
      const days = daysRaw && daysRaw !== 'all' ? Number(daysRaw) : 7;
      if (days !== null && (!Number.isFinite(days) || days <= 0 || days > 365)) {
        throw new HttpError(400, 'days 参数无效（1–365 或 all）');
      }
      const limitRaw = q.get('limit') ? Number(q.get('limit')) : 15;
      const report = await usageAudit.queryAsync({
        days,
        projectId: callerProject.id,
        projectName: callerProject.name,
        limit: Number.isFinite(limitRaw) ? Math.min(50, Math.max(1, limitRaw)) : 15,
        maxRefresh: 60,
      });
      return send(res, 200, report);
    }
    if (method === 'POST' && pathname === '/api/peer/checkpoint') {
      if (!(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) throw new HttpError(415, '需要 application/json');
      const body = parseJson(await readBody(req)) as Partial<CheckpointBody>;
      const callerTask = store.getTask(caller.session.taskId);
      if (!callerTask) throw new HttpError(404, '当前任务不存在');
      return send(res, 200, saveCheckpoint(callerTask.id, body.note));
    }
    if (method === 'POST' && pathname === '/api/peer/send') {
      if (!(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) throw new HttpError(415, '需要 application/json');
      const body = parseJson(await readBody(req)) as unknown as PeerSendBody;
      return send(res, 200, collab.sendPeer(caller.session.id, body));
    }
    if (method === 'GET' && pathname === '/api/peer/delegations') {
      return send(res, 200, collab.listDelegations(caller.session.id));
    }
    const delegationPost = pathname.match(/^\/api\/peer\/(delegate|rework|done|cancel)$/);
    if (method === 'POST' && delegationPost) {
      if (!(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) throw new HttpError(415, '需要 application/json');
      const body = parseJson(await readBody(req)) as unknown;
      const sid = caller.session.id;
      switch (delegationPost[1]) {
        case 'delegate': return send(res, 200, collab.delegate(sid, body as PeerDelegateBody));
        case 'rework': return send(res, 200, collab.rework(sid, body as PeerDelegationActionBody));
        case 'done': return send(res, 200, collab.settle(sid, body as PeerDelegationActionBody, 'accepted'));
        default: return send(res, 200, collab.settle(sid, body as PeerDelegationActionBody, 'canceled'));
      }
    }
    throw new HttpError(404, '未找到协作接口');
  }

  async function handleHook(req: http.IncomingMessage, res: http.ServerResponse) {
    if (req.method !== 'POST') throw new HttpError(405, 'method not allowed');
    const got = Buffer.from(req.headers.authorization ?? '');
    const want = Buffer.from(`Bearer ${cfg.token}`);
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) throw new HttpError(401, 'unauthorized');
    const b = parseJson(await readBody(req)) as Partial<HookBody>;
    if (typeof b.sessionId !== 'string' || typeof b.event !== 'string') throw new HttpError(400, 'bad hook body');
    const hookBody = b as HookBody;
    const hookRes = sessions.hook(hookBody);
    let needTelemetry = false;
    if (!hookRes && hookBody.agent === 'agy') {
      // Forward verified agy background subagent hooks exclusively to StreamWatcher so Dialog mode reflects
      // real-time subagent progress without ever mutating parent session status, nativeSessionId, or cards.
      const p = (hookBody.payload ?? {}) as Record<string, unknown>;
      const conv = typeof p.conversationId === 'string' ? p.conversationId.trim() : '';
      const parent = conv ? sessions.list().find(s => s.id === hookBody.sessionId && s.status !== 'exited') : undefined;
      if (parent && parent.nativeSessionId && conv.toLowerCase() !== parent.nativeSessionId.toLowerCase()) {
        const known = streamWatcher.knowsSubagent(parent.id, conv);
        let isChild = known;
        if (!isChild) {
          const st = agyConversationState(conv);
          isChild = st.kind === 'subagent' && st.parentIds.some(id => id.toLowerCase() === parent.nativeSessionId!.toLowerCase());
        }
        if (isChild) streamWatcher.onSubagentHook(parent.id, hookBody.event, p, hookBody.at);
      }
    }
    if (hookRes) { // unknown sessions are logged and ignored
      const latest = sessions.list().find(s => s.id === hookBody.sessionId);
      if (latest) {
        // A late Stop of a turn that already ended must not drop the activity of the turn running now.
        if (!(hookRes.alreadySettled && latest.status === 'working')) {
          activity.onHook(latest, hookBody.event, (hookBody.payload ?? {}) as Record<string, unknown>, {
            intermediateStop: hookRes.intermediateStop,
          });
        }
        streamWatcher.onHook(latest.id);
      }
      if (!hookRes.intermediateStop) {
        observeQuota(hookBody);
        if (!hookRes.systemInjected) {
          autoRename(hookBody);
          updateLastPrompt(hookBody, hookRes.userTurn);
        }
        if (hookBody.event === 'UserPromptSubmit' || hookBody.event === 'PreInvocation') {
          collab.onPromptStart(hookBody.sessionId, hookRes.systemInjected === true);
        }
        if (hookBody.event === 'Stop' && !hookRes.alreadySettled) onStop(hookBody);
        else if (hookBody.event === 'StopFailure' && !hookRes.alreadySettled) {
          const task = latest ? store.getTask(latest.taskId) : undefined;
          if (latest && task && task.sessionId === latest.id) {
            const p = (hookBody.payload ?? {}) as Record<string, unknown>;
            const err = typeof p.error === 'string' ? p.error.trim() : '';
            const last = typeof p.last_assistant_message === 'string' ? p.last_assistant_message.trim() : '';
            const lim = detectLimit(latest.agent, 'StopFailure', p);
            const isLimit = Boolean(lim) || err === 'rate_limit' || err === 'billing_error' || err === 'quota_exceeded';
            const message = lim?.message || last || (err ? `API 返回 ${err}` : undefined);
            if (task.roomId) {
              void rooms.onMemberStop({
                task,
                session: latest,
                replyText: null,
                canceledOrLimit: true,
                failure: { kind: isLimit ? 'limit' : 'error', message: message ?? 'API 调用失败' },
              });
            } else {
              collab.onPrimaryStop({
                task,
                session: latest,
                replyText: '',
                canceledOrLimit: true,
                failure: { kind: isLimit ? 'limit' : 'error', ...(message ? { message } : {}) },
              });
            }
          }
        }
        if (hookBody.event === 'Stop' || hookBody.event === 'PostInvocation') {
          needTelemetry = true;
          taskSearcher.notifyTaskChanged();
        }
      }
    }
    send(res, 204);
    if (needTelemetry) setImmediate(() => refreshTelemetry(true));
  }

  function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, pathname: string) {
    const decodedPath = safeDecode(pathname);
    if (decodedPath.includes('\0')) throw new HttpError(400, '路径参数无效');
    const secHeaders = buildStaticHeaders(cockpit?.getAllowedPluginFrameOrigins() ?? []);
    if (!fs.existsSync(path.join(DIST, 'index.html'))) {
      res.writeHead(404, { ...secHeaders, 'content-type': 'text/plain; charset=utf-8' }).end('web/dist 不存在，请先运行 npm run build');
      return;
    }
    let file = path.join(DIST, decodedPath);
    const inside = file === DIST || file.startsWith(DIST + path.sep);
    if (!inside || !fs.existsSync(file) || !fs.statSync(file).isFile()) file = path.join(DIST, 'index.html'); // SPA fallback
    res.writeHead(200, { ...secHeaders, 'content-type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream' });
    if (req.method === 'HEAD') res.end();
    // pipeline: a read error (file replaced by a rebuild mid-request) ends this response instead of crashing the server.
    else pipeline(fs.createReadStream(file), res, e => { if (e && e.code !== 'ERR_STREAM_PREMATURE_CLOSE') console.warn('[static]', file, e.message); });
  }

  cockpit = createCockpitController({
    stateDir: cfg.stateDir,
    getProjects: () => store.projects(),
    getTasks: () => store.tasks(),
    getSessions: () => sessions.list(),
    getCards: () => store.cards(),
    getActivity: () => activity.all(),
    getGitMap: () => Object.fromEntries(gitMap),
    getQuotas: () => quota.all(),
    getAvailableAgents: currentAgents,
    getActiveSessions: () => sessions.activeRepoSessions(),
    createTask: body => createTask(body),
    broadcastCockpit: snap => broadcast({ t: 'cockpit', cockpit: snap }),
    onConfigChanged: () => { mobile?.onCockpitConfigChanged(); },
    onNotify: ev => { mobile?.sendCockpitAlert(ev); },
  });
  sessions.setRepoGuard({
    resolveRepoKey: dir => cockpit!.locks.resolveRepoKey(dir),
    checkRepoAccess: (dir, opts) => cockpit!.locks.checkRepoAccessForSession(dir, opts),
  });
  sessions.setCompiledMemoryProvider(dir => cockpit!.getCompiledMemoryForPath(dir));
  sessions.setOnSyntheticStop(ev => {
    const latest = sessions.list().find(s => s.id === ev.sessionId);
    if (!latest) return;
    // Promote any delivered reply-back obligations (or preserve seededInitialHop) when PreInvocation was missed.
    collab.onPromptStart(ev.sessionId, ev.systemInjected === true);
    const synthBody: HookBody = {
      sessionId: ev.sessionId,
      agent: ev.agent,
      event: 'Stop',
      at: ev.at,
      payload: {
        transcriptPath: ev.transcriptPath,
        last_assistant_message: ev.reply,
        _synthetic: true,
        _turnSeq: ev.turnSeq,
      },
    };
    activity.onHook(latest, 'Stop', synthBody.payload as Record<string, unknown>);
    streamWatcher.onHook(latest.id);
    onStop(synthBody);
    taskSearcher.notifyTaskChanged();
    setImmediate(() => refreshTelemetry(true));
  });
  sessions.setOnSyntheticFailure(ev => {
    const latest = sessions.list().find(s => s.id === ev.sessionId);
    const task = latest ? store.getTask(latest.taskId) : undefined;
    if (!latest || !task || task.sessionId !== latest.id) return;
    if (task.delegation && task.phase === 'archived') return;
    streamWatcher.onHook(latest.id);
    if (task.roomId) {
      // The next turn runs under the same dispatch: ending it here would hand the repo write lock to another member.
      if (ev.superseded) return;
      void rooms.onMemberStop({
        task,
        session: latest,
        replyText: null,
        canceledOrLimit: true,
        ...(ev.undelivered ? { undelivered: true } : {}),
        failure: { kind: ev.kind, message: ev.message },
      });
    } else {
      collab.onPrimaryStop({
        task,
        session: latest,
        replyText: '',
        canceledOrLimit: true,
        failure: { kind: ev.kind, message: ev.message },
      });
    }
  });

  mobile = createMobileController({
    distDir: DIST,
    mainPort: cfg.port,
    mobilePort: cfg.mobilePort,
    stateDir: cfg.stateDir,
    store,
    sessions,
    activity,
    cockpit,
    availableAgents: currentAgents,
    onClientConnect: () => { refreshCodexQuota(true); refreshAgyImageQuota(); },
    snapshot,
    createTask,
    renameTask,
    resumeTask,
    feedback,
    switchAgent,
    forward,
    setTaskPhase: (task, phase) => setPhase(task, phase),
    archiveTask,
    searchTasks: (q, opts) => taskSearcher.search(q, opts),
    saveAttachment,
    async listChanges(projectId) {
      const project = store.getProject(projectId);
      if (!project) throw new HttpError(404, '项目不存在');
      invalidateProjectGitCache(project.path);
      const changes = await listChanges(project.path);
      await syncGitFromChanges(project.id, project.path, changes.git);
      return changes;
    },
    readDiff(projectId, relPath) {
      const project = store.getProject(projectId);
      if (!project) throw new HttpError(404, '项目不存在');
      return readDiff(project.path, relPath);
    },
    openRawPreview(projectId, relPath) {
      const project = store.getProject(projectId);
      if (!project) throw new HttpError(404, '项目不存在');
      // The phone UI only previews images; keep paired devices from pulling video/audio/PDF bytes they never display.
      if (rawPreviewOf(relPath)?.kind !== 'image') throw new HttpError(415, '手机端只支持预览图片');
      return openRawPreview(project.path, relPath);
    },
    forwardHttpError(err) {
      const cockpitErr = cockpit?.forwardCockpitError(err);
      if (cockpitErr) return { status: cockpitErr.status, message: cockpitErr.message, code: cockpitErr.code };
      if (err instanceof HttpError) return { status: err.status, message: err.message, code: err.code };
      if (err instanceof WorkspaceError || err instanceof CollabError || err instanceof RoomError) return { status: err.status, message: err.message };
      return null;
    },
  });

  // DNS rebinding: a foreign page re-pointed at 127.0.0.1 sends same-origin GETs without Origin, but its Host is foreign.
  const hosts = new Set([...allowed].map(o => new URL(o).host));

  const server = http.createServer((req, res) => {
    const run = async () => {
      let pathname: string;
      try {
        pathname = new URL(req.url ?? '/', 'http://x').pathname;
      } catch {
        throw new HttpError(400, '请求 URL 无效');
      }
      if (!hosts.has(req.headers.host ?? '')) throw new HttpError(403, 'Host 不被允许');
      if (pathname === '/hook') return handleHook(req, res);
      if (pathname.startsWith('/api/peer/')) return handlePeer(req, res, pathname);
      if (pathname.startsWith('/api/')) return handleApi(req, res, pathname);
      if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, pathname);
      throw new HttpError(404, 'not found');
    };
    run().catch(e => {
      if (res.headersSent) return;
      const cockpitErr = cockpit?.forwardCockpitError(e);
      if (cockpitErr) {
        send(res, cockpitErr.status, {
          error: cockpitErr.message,
          ...(cockpitErr.code && { code: cockpitErr.code }),
          ...(cockpitErr.extra ?? {}),
        });
        return;
      }
      const mobErr = mobile?.forwardMobileError(e);
      if (mobErr) {
        send(res, mobErr.status, { error: mobErr.message, ...(mobErr.code && { code: mobErr.code }) });
        return;
      }
      if (e instanceof HttpError || e instanceof WorkspaceError || e instanceof CollabError || e instanceof RoomError) {
        const extra = e instanceof HttpError ? { ...(e.code && { code: e.code }), ...e.extra } : {};
        send(res, e.status, { error: e.message, ...extra });
      } else {
        console.error('[http]', e);
        send(res, 500, { error: '服务器内部错误' });
      }
    });
  });
  server.keepAliveTimeout = 60_000;
  server.headersTimeout = 65_000;

  // Poll git, live usage, and transcript activity only while somebody is looking; unref so timers never keep the process alive.
  const gitTimer = setInterval(() => { if (hasConnectedClients()) void refreshAllGit(); }, 10_000);
  gitTimer.unref();
  let lastCodexQuotaPollAt = 0;
  let lastAgyQuotaPollAt = 0;
  const usageTimer = setInterval(() => {
    if (!hasConnectedClients()) return;
    const now = Date.now();
    const live = sessions.list();
    if (live.some(s => s.status === 'working')) refreshTelemetry();
    const hasActiveCodex = live.some(s => s.agent === 'codex' && s.status === 'working') || hasLiveCustomCodexSession();
    if (now - lastCodexQuotaPollAt >= 8_000 && hasActiveCodex) {
      lastCodexQuotaPollAt = now;
      refreshCodexQuota(true);
    }
    if (now - lastAgyQuotaPollAt >= 8_000) {
      lastAgyQuotaPollAt = now;
      refreshAgyImageQuota(now);
    }
  }, 4_000);
  usageTimer.unref();
  const activityTimer = setInterval(() => {
    if (clients.size && activity.hasActive()) activity.tick();
  }, 750);
  activityTimer.unref();
  let pruningAttachments = false;
  const runAttachmentGc = () => {
    if (pruningAttachments) return;
    pruningAttachments = true;
    void pruneAttachments(cfg.stateDir, attachmentReferences)
      .catch(e => console.warn('[attachments]', e))
      .finally(() => { pruningAttachments = false; });
  };
  const attachmentGcTimer = setInterval(runAttachmentGc, ATTACHMENT_GC_INTERVAL_MS);
  attachmentGcTimer.unref();
  const initialAttachmentGc = setTimeout(runAttachmentGc, 5_000);
  initialAttachmentGc.unref();
  server.on('close', () => {
    clearInterval(archiveTimer);
    clearInterval(gitTimer);
    clearInterval(usageTimer);
    clearInterval(activityTimer);
    clearInterval(attachmentGcTimer);
    clearTimeout(initialAttachmentGc);
    streamWatcher.close();
    void mobile?.close();
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    let pathname: string;
    try {
      pathname = new URL(req.url ?? '/', 'http://x').pathname;
    } catch {
      try {
        socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
        socket.destroy();
      } catch { /* ignore */ }
      return;
    }
    const origin = req.headers.origin;
    if (pathname !== '/ws' || origin === undefined || !allowed.has(origin) || !hosts.has(req.headers.host ?? '')) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
  });

  wss.on('connection', ws => {
    refreshCodexQuota(true);
    refreshAgyImageQuota();
    clients.add(ws);
    if (activity.hasActive()) activity.tick();
    void refreshAllGit(); // fill in (or freshen) git state for a client that just opened
    const dropWs = () => {
      clients.delete(ws);
      streamWatcher.unwatchClient(ws);
    };
    ws.on('close', dropWs);
    ws.on('error', dropWs);
    ws.send(JSON.stringify({ t: 'snapshot', state: snapshot() } satisfies ServerMsg));
    for (const r of sessions.replays()) ws.send(JSON.stringify({ t: 'replay', id: r.id, d: r.d } satisfies ServerMsg));
    ws.on('message', raw => {
      let m: ClientMsg;
      try { m = JSON.parse(raw.toString()) as ClientMsg; } catch { return; }
      if (!m || typeof m !== 'object') return;
      if (m.t === 'in' && typeof m.id === 'string' && typeof m.d === 'string') {
        if (m.d === '\x03' || m.d === '\x1b') {
          sessions.input(m.id, m.d);
        } else if (!rooms.checkTerminalInputLock(m.id).allowed) {
          // room lock active
        } else {
          const repoCheck = sessions.checkSessionWriteAllowed(m.id);
          if (!repoCheck.allowed) {
            if (ws.readyState === 1) {
              ws.send(JSON.stringify({ t: 'error', code: 'repo-locked-by-run', message: repoCheck.message } satisfies ServerMsg));
            }
          } else {
            sessions.input(m.id, m.d);
          }
        }
      }
      else if (m.t === 'interactive-input' && typeof m.id === 'string') {
        const reqId = typeof m.reqId === 'string' ? m.reqId : undefined;
        const reply = (result: { ok: boolean; reason?: 'busy' | 'blocked' | 'invalid' | 'exited' | 'too-large' | 'aborted' }) => {
          if (ws.readyState === 1) {
            ws.send(JSON.stringify({
              t: 'interactive-input-result',
              id: m.id,
              ...(reqId ? { reqId } : {}),
              ...result,
            } satisfies ServerMsg));
          }
        };
        if (m.keys !== undefined && (!Array.isArray(m.keys) || !m.keys.every((k): k is InteractiveKey => typeof k === 'string'))) {
          reply({ ok: false, reason: 'invalid' });
        } else if (m.text !== undefined && typeof m.text !== 'string') {
          reply({ ok: false, reason: 'invalid' });
        } else if (!rooms.checkTerminalInputLock(m.id).allowed) {
          reply({ ok: false, reason: 'blocked' });
        } else {
          sessions.interactiveInput(
            m.id,
            { keys: m.keys, text: m.text, submit: m.submit === true },
            reply,
          );
        }
      }
      else if (m.t === 'clear-input' && typeof m.id === 'string' && typeof m.d === 'string') {
        const result = sessions.clearInput(m.id, m.d, m.draftSeq, true);
        ws.send(JSON.stringify({ t: 'draft-action-result', id: m.id, action: 'clear', ...result } satisfies ServerMsg));
      }
      else if (m.t === 'confirm-clear-input' && typeof m.id === 'string') {
        sessions.confirmClearInput(m.id, typeof m.draftSeq === 'number' ? m.draftSeq : undefined);
      }
      else if (m.t === 'confirm-empty-draft' && typeof m.id === 'string' && typeof m.draftSeq === 'number') sessions.confirmEmptyDraft(m.id, m.draftSeq);
      else if (m.t === 'send-draft' && typeof m.id === 'string') {
        if (!rooms.checkTerminalInputLock(m.id).allowed) {
          ws.send(JSON.stringify({ t: 'draft-action-result', id: m.id, action: 'send', ok: false, reason: 'busy' } satisfies ServerMsg));
        } else {
          const result = sessions.sendDraft(m.id, m.draftSeq, true);
          ws.send(JSON.stringify({ t: 'draft-action-result', id: m.id, action: 'send', ...result } satisfies ServerMsg));
        }
      }
      else if (m.t === 'cancel-pending-input' && typeof m.id === 'string' && typeof m.pendingId === 'string') sessions.cancelPendingInput(m.id, m.pendingId);
      else if (m.t === 'retry-pending-input' && typeof m.id === 'string' && typeof m.pendingId === 'string') sessions.retryPendingInput(m.id, m.pendingId);
      else if (m.t === 'resize' && typeof m.id === 'string') sessions.resize(m.id, Number(m.cols), Number(m.rows));
      else if (m.t === 'watch-stream' && typeof m.id === 'string') {
        sessions.flushDraft(m.id);
        streamWatcher.watch(ws, m.id);
      }
      else if (m.t === 'unwatch-stream' && typeof m.id === 'string') streamWatcher.unwatch(ws, m.id);
      else if (m.t === 'want-replay' && typeof m.id === 'string' && !sessions.hasLiveBuffer(m.id)) {
        ws.send(JSON.stringify({ t: 'replay', id: m.id, d: sessions.replayOf(m.id) ?? '' } satisfies ServerMsg));
      }
    });
  });

  server.once('close', () => {
    taskSearcher.close();
    void cockpit?.shutdown();
  });

  return { server, wss, mobile, taskSearcher, cockpit };
}
