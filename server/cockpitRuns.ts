import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import type {
  CockpitApprovalArtifact,
  CockpitApprovalStatus,
  CockpitApprovalView,
  CockpitAuditEntry,
  CockpitCardInput,
  CockpitLockMode,
  CockpitLockTarget,
  CockpitRiskLevel,
  CockpitRunOrigin,
  CockpitRunStatus,
  CockpitRunView,
  Project,
  SessionInfo,
  Task,
} from '../shared/protocol.ts';
import {
  CockpitConfigError,
  canonicalJson,
  computeActionSpecSha256,
  sha256Hex,
  validatePlaybookParams,
  type CockpitPlaybookConfig,
  type LoadedCockpitConfig,
} from './cockpitConfig.ts';
import { sanitizeCardInputList } from './cockpitConnectors.ts';
import {
  CockpitLockError,
  atomicCreateJsonFile,
  atomicWriteJsonFile,
  confirmProcessTreeExited,
  type CockpitLockManager,
  type PersistedRepoLock,
} from './cockpitLock.ts';

const MAX_APPROVAL_FILES = 16;
const MAX_APPROVAL_SINGLE_FILE_BYTES = 1 * 1024 * 1024;
const MAX_APPROVAL_TOTAL_BYTES = 5 * 1024 * 1024;
const MAX_ARTIFACT_PREVIEW_BYTES = 4096;
const MAX_RUN_STDOUT_BYTES = 512 * 1024;
const MAX_RUN_STDERR_BYTES = 256 * 1024;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{8,128}$/;
const RETENTION_MS = 14 * 86_400_000;
const MAX_RETAINED_IDEMPOTENCY = 2000;

export const AUTO_UNLOCKABLE_TERMINAL_STATUSES = new Set<CockpitRunStatus>([
  'succeeded',
  'failed',
  'timed_out',
  'rejected',
  'expired',
  'invalidated',
]);

export interface CockpitApprovedActionSnapshot {
  playbookId: string;
  command: string[];
  cwd?: string;
  riskLevel: CockpitRiskLevel;
  allowMobileApprove: boolean;
  lockMode: CockpitLockMode;
  lockTarget?: CockpitLockTarget;
  timeoutMs: number;
  validatedParams: Record<string, unknown>;
  actionSpecSha256: string;
}

export interface CockpitApprovalRecord {
  approvalId: string;
  runId: string;
  version: number;
  status: CockpitApprovalStatus;
  riskLevel: CockpitRiskLevel;
  allowMobileApprove: boolean;
  title: string;
  summary: string;
  targetLabel?: string;
  artifacts: CockpitApprovalArtifact[];
  contentSha256: string;
  actionPlaybookId: string;
  actionSpecSha256: string;
  validatedActionParams: Record<string, unknown>;
  approvedActionSnapshot?: CockpitApprovedActionSnapshot;
  snapshotDirRel?: string;
  nonce?: string;
  createdAt: number;
  expiresAt: number;
  decidedAt?: number;
  decidedBy?: string;
  decisionNote?: string;
  invalidReason?: string;
}

export interface CockpitRunRecord {
  version: 1;
  runId: string;
  playbookId: string;
  playbookName: string;
  kind: 'script' | 'cli_session';
  riskLevel: CockpitRiskLevel;
  lockMode: CockpitLockMode;
  trigger: {
    source: 'scheduler' | 'desktop' | 'mobile' | 'catchup';
    actorId: string;
    scheduleId?: string;
    slotKey?: string;
    idempotencyKey?: string;
  };
  origin?: CockpitRunOrigin;
  actionKey?: string;
  params: Record<string, unknown>;
  groupId?: string;
  projectId?: string;
  canonicalLockKey?: string;
  status: CockpitRunStatus;
  pid?: number;
  pgid?: number;
  linkedTaskId?: string;
  linkedSessionId?: string;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  exitCode?: number | null;
  summary?: string;
  errorCode?: string;
  error?: string;
  cards?: CockpitCardInput[];
  approval?: CockpitApprovalRecord;
  resolution?: {
    resolvedAt: number;
    actorId: string;
    note: string;
    releasedLock?: boolean;
  };
}

export interface ClaimRecord {
  version: 1;
  kind: 'slot' | 'catchup';
  slotKey: string;
  scheduleId: string;
  slotAt: number;
  runId: string;
  createdAt: number;
  state?: 'active' | 'orphaned_missed';
}

export interface IdempotencyRecord {
  version: 1;
  scopeKey: string;
  requestHash: string;
  state: 'in_progress' | 'completed' | 'unknown_outcome';
  statusCode?: number;
  responseBody?: unknown;
  runId?: string;
  createdAt: number;
  updatedAt: number;
}

export class CockpitRunError extends Error {
  status: number;
  code: string;
  extra?: Record<string, unknown>;
  constructor(status: number, message: string, code: string, extra?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

function timingSafeStrEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function computeContentSha256(items: Array<{ id: string; relPath: string; sha256: string }>): string {
  const lines = [...items]
    .sort((a, b) => a.id.localeCompare(b.id) || a.relPath.localeCompare(b.relPath))
    .map(x => `${x.id}:${x.relPath}:${x.sha256}`);
  return sha256Hex(lines.join('\n'));
}

function resolveArtifactPathStrict(artifactsRoot: string, relPath: string): string {
  if (!relPath || relPath.includes('\0') || path.isAbsolute(relPath)) {
    throw new CockpitRunError(400, `非法产物相对路径：${relPath}`, 'invalid-artifact-path');
  }
  const normRel = relPath.replaceAll('\\', '/');
  if (normRel.split('/').some(seg => seg === '..' || seg === '')) {
    throw new CockpitRunError(400, `产物路径不允许越界：${relPath}`, 'invalid-artifact-path');
  }
  const rootReal = fs.realpathSync.native(artifactsRoot);
  const candidate = path.resolve(rootReal, normRel);
  if (candidate !== rootReal && !candidate.startsWith(rootReal + path.sep)) {
    throw new CockpitRunError(400, `产物路径超出允许目录：${relPath}`, 'invalid-artifact-path');
  }
  let targetReal: string;
  try {
    targetReal = fs.realpathSync.native(candidate);
  } catch {
    throw new CockpitRunError(409, `审批产物文件已缺失：${relPath}`, 'artifact-tampered');
  }
  if (!targetReal.startsWith(rootReal + path.sep)) {
    throw new CockpitRunError(409, `审批产物符号链接逃逸：${relPath}`, 'artifact-tampered');
  }
  const st = fs.statSync(targetReal);
  if (!st.isFile()) {
    throw new CockpitRunError(409, `审批产物不是普通文件：${relPath}`, 'artifact-tampered');
  }
  return targetReal;
}

function readBoundedArtifacts(
  artifactsRoot: string,
  specs: Array<{ id: string; label: string; relPath: string }>,
): {
  artifacts: CockpitApprovalArtifact[];
  buffers: Map<string, Buffer>;
  contentSha256: string;
} {
  if (!Array.isArray(specs) || specs.length === 0) {
    throw new CockpitRunError(400, '审批卡必须至少包含 1 个产物文件', 'invalid-approval-request');
  }
  if (specs.length > MAX_APPROVAL_FILES) {
    throw new CockpitRunError(400, `审批产物文件数超过上限 ${MAX_APPROVAL_FILES}`, 'artifact-limit-exceeded');
  }
  const buffers = new Map<string, Buffer>();
  const artifacts: CockpitApprovalArtifact[] = [];
  const seenIds = new Set<string>();
  let totalBytes = 0;

  for (const spec of specs) {
    const id = typeof spec.id === 'string' ? spec.id.trim() : '';
    const label = typeof spec.label === 'string' && spec.label.trim() ? spec.label.trim().slice(0, 120) : id;
    const relPath = typeof spec.relPath === 'string' ? spec.relPath.trim().replaceAll('\\', '/') : '';
    if (!id || !/^[A-Za-z0-9_.:-]{1,64}$/.test(id) || seenIds.has(id)) {
      throw new CockpitRunError(400, `审批产物 ID 无效或重复：${id}`, 'invalid-approval-request');
    }
    seenIds.add(id);
    const absPath = resolveArtifactPathStrict(artifactsRoot, relPath);
    const st = fs.statSync(absPath);
    if (st.size > MAX_APPROVAL_SINGLE_FILE_BYTES) {
      throw new CockpitRunError(400, `产物 ${label} 超过单文件上限 1 MB`, 'artifact-limit-exceeded');
    }
    totalBytes += st.size;
    if (totalBytes > MAX_APPROVAL_TOTAL_BYTES) {
      throw new CockpitRunError(400, `审批产物总大小超过上限 5 MB`, 'artifact-limit-exceeded');
    }
    const buf = fs.readFileSync(absPath);
    if (buf.length > MAX_APPROVAL_SINGLE_FILE_BYTES) {
      throw new CockpitRunError(400, `产物 ${label} 超过单文件上限 1 MB`, 'artifact-limit-exceeded');
    }
    const hash = sha256Hex(buf);
    const previewText = buf.subarray(0, MAX_ARTIFACT_PREVIEW_BYTES).toString('utf8');
    buffers.set(relPath, buf);
    artifacts.push({ id, label, relPath, sha256: hash, sizeBytes: buf.length, previewText });
  }

  return {
    artifacts,
    buffers,
    contentSha256: computeContentSha256(artifacts),
  };
}

function makeReadOnlyRecursive(dir: string): void {
  try {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) makeReadOnlyRecursive(full);
      else fs.chmodSync(full, 0o444);
    }
  } catch { /* best-effort on Windows */ }
}

function removeDirForceSafe(dir: string): void {
  if (!fs.existsSync(dir)) return;
  try {
    const walk = (d: string) => {
      for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, ent.name);
        try { fs.chmodSync(full, 0o666); } catch { /* ignore */ }
        if (ent.isDirectory()) walk(full);
      }
    };
    walk(dir);
  } catch { /* ignore */ }
  fs.rmSync(dir, { recursive: true, force: true });
}

export function toApprovalView(a: CockpitApprovalRecord): CockpitApprovalView {
  return {
    approvalId: a.approvalId,
    runId: a.runId,
    version: a.version,
    status: a.status,
    riskLevel: a.riskLevel,
    allowMobileApprove: a.allowMobileApprove,
    title: a.title,
    summary: a.summary,
    ...(a.targetLabel ? { targetLabel: a.targetLabel } : {}),
    artifacts: a.artifacts.map(art => ({
      id: art.id,
      label: art.label,
      relPath: art.relPath,
      sha256: art.sha256,
      sizeBytes: art.sizeBytes,
      previewText: art.previewText,
    })),
    contentSha256: a.contentSha256,
    ...(a.status === 'pending' && a.nonce ? { nonce: a.nonce } : {}),
    createdAt: a.createdAt,
    expiresAt: a.expiresAt,
    ...(a.decidedAt !== undefined ? { decidedAt: a.decidedAt } : {}),
    ...(a.decidedBy ? { decidedBy: a.decidedBy } : {}),
    ...(a.decisionNote ? { decisionNote: a.decisionNote } : {}),
    ...(a.invalidReason ? { invalidReason: a.invalidReason } : {}),
  };
}

export function toRunView(r: CockpitRunRecord): CockpitRunView {
  return {
    runId: r.runId,
    playbookId: r.playbookId,
    playbookName: r.playbookName,
    kind: r.kind,
    riskLevel: r.riskLevel,
    trigger: {
      source: r.trigger.source,
      ...(r.trigger.scheduleId ? { scheduleId: r.trigger.scheduleId } : {}),
      ...(r.trigger.slotKey ? { slotKey: r.trigger.slotKey } : {}),
    },
    ...(r.origin ? { origin: { ...r.origin } } : {}),
    ...(r.actionKey ? { actionKey: r.actionKey } : {}),
    ...(r.groupId ? { groupId: r.groupId } : {}),
    ...(r.projectId ? { projectId: r.projectId } : {}),
    status: r.status,
    ...(r.linkedTaskId ? { linkedTaskId: r.linkedTaskId } : {}),
    ...(r.linkedSessionId ? { linkedSessionId: r.linkedSessionId } : {}),
    createdAt: r.createdAt,
    ...(r.startedAt !== undefined ? { startedAt: r.startedAt } : {}),
    ...(r.finishedAt !== undefined ? { finishedAt: r.finishedAt } : {}),
    ...(r.exitCode !== undefined ? { exitCode: r.exitCode } : {}),
    ...(r.summary ? { summary: r.summary } : {}),
    ...(r.errorCode ? { errorCode: r.errorCode } : {}),
    ...(r.error ? { error: r.error } : {}),
    ...(r.cards ? { cards: r.cards } : {}),
    ...(r.approval ? { approval: toApprovalView(r.approval) } : {}),
    ...(r.resolution ? { resolution: { ...r.resolution } } : {}),
  };
}

export interface OrphanedSlotClaim {
  scheduleId: string;
  slotKey: string;
  slotAt: number;
}

export interface CockpitRunManagerOptions {
  stateDir: string;
  locks: CockpitLockManager;
  getConfig: () => LoadedCockpitConfig;
  getProjects: () => readonly Project[];
  now?: () => number;
  onChange?: () => void;
  onNotifyApproval?: (run: CockpitRunRecord) => void;
  onNotifyRunFinished?: (run: CockpitRunRecord) => void;
}

export class CockpitRunManager {
  private readonly cockpitDir: string;
  private readonly runsDir: string;
  private readonly claimsDir: string;
  private readonly idempotencyDir: string;
  private readonly auditFile: string;
  private readonly locks: CockpitLockManager;
  private readonly getConfig: () => LoadedCockpitConfig;
  private readonly getProjects: () => readonly Project[];
  private readonly now: () => number;
  private readonly onChange: () => void;
  private readonly onNotifyApproval?: (run: CockpitRunRecord) => void;
  private readonly onNotifyRunFinished?: (run: CockpitRunRecord) => void;

  private readonly runs = new Map<string, CockpitRunRecord>();
  private readonly activeChildren = new Map<string, { child: ChildProcess; lockKey?: string }>();

  constructor(opts: CockpitRunManagerOptions) {
    this.cockpitDir = path.join(opts.stateDir, 'cockpit');
    this.runsDir = path.join(this.cockpitDir, 'runs');
    this.claimsDir = path.join(this.cockpitDir, 'claims');
    this.idempotencyDir = path.join(this.cockpitDir, 'idempotency');
    this.auditFile = path.join(this.cockpitDir, 'audit.jsonl');
    this.locks = opts.locks;
    this.getConfig = opts.getConfig;
    this.getProjects = opts.getProjects;
    this.now = opts.now ?? (() => Date.now());
    this.onChange = opts.onChange ?? (() => {});
    this.onNotifyApproval = opts.onNotifyApproval;
    this.onNotifyRunFinished = opts.onNotifyRunFinished;
  }

  runDir(runId: string): string {
    return path.join(this.runsDir, runId);
  }

  runFile(runId: string): string {
    return path.join(this.runDir(runId), 'run.json');
  }

  artifactsDir(runId: string): string {
    return path.join(this.runDir(runId), 'artifacts');
  }

  isManagedRunActive(runId: string): boolean {
    return this.activeChildren.has(runId);
  }

  // ---- Audit log (append-only JSONL) ----

  appendAudit(entry: Omit<CockpitAuditEntry, 'ts'> & { ts?: number }): void {
    const full: CockpitAuditEntry = { ts: entry.ts ?? this.now(), ...entry };
    try {
      fs.mkdirSync(this.cockpitDir, { recursive: true });
      fs.appendFileSync(this.auditFile, `${JSON.stringify(full)}\n`, 'utf8');
    } catch (e) {
      console.warn('[cockpit-audit] 写入失败：', (e as Error).message);
    }
  }

  readAudit(limit = 100): CockpitAuditEntry[] {
    const cap = Math.max(1, Math.min(500, Math.round(limit)));
    if (!fs.existsSync(this.auditFile)) return [];
    try {
      const lines = fs.readFileSync(this.auditFile, 'utf8').trim().split(/\r?\n/).filter(Boolean);
      const out: CockpitAuditEntry[] = [];
      for (let i = lines.length - 1; i >= 0 && out.length < cap; i--) {
        try {
          out.push(JSON.parse(lines[i]) as CockpitAuditEntry);
        } catch { /* skip corrupt line */ }
      }
      return out;
    } catch {
      return [];
    }
  }

  // ---- Persistence helpers ----

  saveRun(run: CockpitRunRecord): void {
    this.runs.set(run.runId, run);
    atomicWriteJsonFile(this.runFile(run.runId), run);
    this.onChange();
  }

  getRun(runId: string): CockpitRunRecord | undefined {
    return this.runs.get(runId);
  }

  listRuns(limit = 50): CockpitRunRecord[] {
    return [...this.runs.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit);
  }

  getAllRuns(): CockpitRunRecord[] {
    return [...this.runs.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  findActiveRunByActionKey(actionKey: string): CockpitRunRecord | undefined {
    for (const r of this.runs.values()) {
      if (r.actionKey !== actionKey) continue;
      if (r.status === 'claimed' || r.status === 'running' || r.status === 'approved_executing') {
        return r;
      }
    }
    return undefined;
  }

  reconcileCliSessionRuns(tasks: readonly Task[], sessions: readonly SessionInfo[], curNow: number): boolean {
    const taskById = new Map(tasks.map(t => [t.id, t]));
    const sessById = new Map(sessions.map(s => [s.id, s]));
    let changed = false;
    for (const run of this.runs.values()) {
      if (run.kind !== 'cli_session' || !run.linkedTaskId) continue;
      if (
        run.status === 'succeeded' ||
        run.status === 'failed' ||
        run.status === 'rejected' ||
        run.status === 'expired' ||
        run.status === 'invalidated'
      ) {
        continue;
      }
      const task = taskById.get(run.linkedTaskId);
      if (!task) {
        // Task was deleted -> invalidate run so routine is NOT falsely marked completed today
        run.status = 'invalidated';
        run.finishedAt = run.finishedAt ?? curNow;
        run.summary = '关联任务已删除';
        this.saveRun(run);
        changed = true;
        continue;
      }
      if (task.sessionId && task.sessionId !== run.linkedSessionId) {
        run.linkedSessionId = task.sessionId;
        this.saveRun(run);
        changed = true;
      }
      if (task.phase === 'approved' || task.phase === 'archived') {
        run.status = 'succeeded';
        run.finishedAt = task.phaseSince || curNow;
        this.saveRun(run);
        changed = true;
        continue;
      }
      const sess = run.linkedSessionId ? sessById.get(run.linkedSessionId) : undefined;
      // If Task is still 'active' (never reached review/approved) and its session exited (any exitCode including 0 or null after restart)
      // or no longer exists, release the actionKey so relaunching never gets permanently wedged on 409.
      if (task.phase === 'active' && (!sess || sess.status === 'exited')) {
        const exitCode = sess?.exitCode ?? null;
        run.status = exitCode !== null && exitCode !== 0 ? 'failed' : 'invalidated';
        run.exitCode = exitCode;
        run.finishedAt = sess?.statusSince || curNow;
        run.summary = exitCode !== null && exitCode !== 0 ? `会话异常退出 (code ${exitCode})` : '关联会话已结束';
        this.saveRun(run);
        changed = true;
      }
    }
    return changed;
  }

  listPendingApprovals(): CockpitApprovalRecord[] {
    const curNow = this.now();
    const out: CockpitApprovalRecord[] = [];
    for (const run of this.runs.values()) {
      const a = run.approval;
      if (!a || a.status !== 'pending') continue;
      if (curNow > a.expiresAt) {
        a.status = 'expired';
        delete a.nonce;
        run.status = 'expired';
        run.finishedAt = curNow;
        this.saveRun(run);
        continue;
      }
      out.push(a);
    }
    return out.sort((a, b) => b.createdAt - a.createdAt);
  }

  findApproval(approvalId: string): { run: CockpitRunRecord; approval: CockpitApprovalRecord } | null {
    for (const run of this.runs.values()) {
      if (run.approval?.approvalId === approvalId) return { run, approval: run.approval };
    }
    return null;
  }

  // ---- Unified Idempotency-Key store (tmp + fs.linkSync) ----

  validateIdempotencyKeyHeader(raw: unknown): string {
    const key = typeof raw === 'string' ? raw.trim() : '';
    if (!IDEMPOTENCY_KEY_RE.test(key)) {
      throw new CockpitRunError(400, '缺少或格式无效的 Idempotency-Key 请求头（需 8-128 位字母数字下划线短横线）', 'missing-idempotency-key');
    }
    return key;
  }

  private idempotencyPath(scopeKey: string): string {
    return path.join(this.idempotencyDir, `${scopeKey}.json`);
  }

  beginIdempotency(opts: {
    method: string;
    pathname: string;
    idempotencyKey: string;
    normalizedBody: unknown;
  }): { kind: 'acquired'; scopeKey: string; requestHash: string } | { kind: 'replay'; statusCode: number; responseBody: unknown } {
    const scopeKey = sha256Hex(`${opts.method.toUpperCase()}\n${opts.pathname}\n${opts.idempotencyKey}`).slice(0, 32);
    const requestHash = sha256Hex(canonicalJson(opts.normalizedBody ?? {}));
    const file = this.idempotencyPath(scopeKey);
    const ts = this.now();
    const record: IdempotencyRecord = {
      version: 1,
      scopeKey,
      requestHash,
      state: 'in_progress',
      createdAt: ts,
      updatedAt: ts,
    };
    const created = atomicCreateJsonFile(file, record);
    if (created) {
      return { kind: 'acquired', scopeKey, requestHash };
    }

    let existing: IdempotencyRecord;
    try {
      existing = JSON.parse(fs.readFileSync(file, 'utf8')) as IdempotencyRecord;
    } catch {
      throw new CockpitRunError(409, '幂等记录已损坏，请更换新的 Idempotency-Key 或人工核查', 'idempotency-unknown-outcome');
    }
    if (existing.requestHash !== requestHash) {
      throw new CockpitRunError(409, '相同 Idempotency-Key 被复用于不同请求内容', 'idempotency-payload-mismatch');
    }
    if (existing.state === 'completed') {
      return {
        kind: 'replay',
        statusCode: existing.statusCode ?? 200,
        responseBody: existing.responseBody,
      };
    }
    if (existing.state === 'unknown_outcome') {
      throw new CockpitRunError(
        409,
        '上一次相同请求在服务重启前未完成，结果未知，请核查后再决定是否使用新幂等键重试',
        'idempotency-unknown-outcome',
        existing.runId ? { runId: existing.runId } : undefined,
      );
    }
    throw new CockpitRunError(409, '相同请求正在处理中，请稍后重试', 'idempotency-in-progress');
  }

  completeIdempotency(scopeKey: string, requestHash: string, statusCode: number, responseBody: unknown, runId?: string): void {
    const file = this.idempotencyPath(scopeKey);
    const ts = this.now();
    const rec: IdempotencyRecord = {
      version: 1,
      scopeKey,
      requestHash,
      state: 'completed',
      statusCode,
      responseBody,
      ...(runId ? { runId } : {}),
      createdAt: ts,
      updatedAt: ts,
    };
    atomicWriteJsonFile(file, rec);
  }

  abortIdempotency(scopeKey: string): void {
    const file = this.idempotencyPath(scopeKey);
    try {
      fs.unlinkSync(file);
    } catch { /* ignore */ }
  }

  // ---- Slot & Catchup Claims (tmp + fs.linkSync) ----

  private slotClaimPath(slotKey: string): string {
    return path.join(this.claimsDir, `slot-${sha256Hex(slotKey).slice(0, 24)}.json`);
  }

  private catchupClaimPath(scheduleId: string, latestSlotKey: string): string {
    return path.join(this.claimsDir, `catchup-${sha256Hex(`${scheduleId}:${latestSlotKey}`).slice(0, 24)}.json`);
  }

  hasValidSlotClaim(slotKey: string): boolean {
    const file = this.slotClaimPath(slotKey);
    if (!fs.existsSync(file)) return false;
    try {
      const rec = JSON.parse(fs.readFileSync(file, 'utf8')) as ClaimRecord;
      if (rec.state === 'orphaned_missed') return false;
      return Boolean(rec.runId && this.runs.has(rec.runId));
    } catch {
      return false;
    }
  }

  tryClaimScheduleSlot(scheduleId: string, slotKey: string, slotAt: number, runId: string): boolean {
    const rec: ClaimRecord = {
      version: 1,
      kind: 'slot',
      slotKey,
      scheduleId,
      slotAt,
      runId,
      createdAt: this.now(),
      state: 'active',
    };
    return atomicCreateJsonFile(this.slotClaimPath(slotKey), rec);
  }

  tryClaimCatchup(scheduleId: string, latestSlotKey: string, slotAt: number, runId: string): { ok: true } | { ok: false; existingRunId?: string } {
    const file = this.catchupClaimPath(scheduleId, latestSlotKey);
    const rec: ClaimRecord = {
      version: 1,
      kind: 'catchup',
      slotKey: latestSlotKey,
      scheduleId,
      slotAt,
      runId,
      createdAt: this.now(),
      state: 'active',
    };
    if (atomicCreateJsonFile(file, rec)) return { ok: true };
    let existingRunId: string | undefined;
    try {
      existingRunId = (JSON.parse(fs.readFileSync(file, 'utf8')) as ClaimRecord).runId;
    } catch { /* ignore */ }
    return { ok: false, existingRunId };
  }

  // ---- Startup crash recovery (Step A / B / C — exhaustive 4-cell matrix) ----

  recoverOnStartup(): { orphanedSlots: OrphanedSlotClaim[] } {
    this.runs.clear();
    const curNow = this.now();
    const cfg = this.getConfig();

    // 1) Load all persisted run.json records
    if (fs.existsSync(this.runsDir)) {
      for (const ent of fs.readdirSync(this.runsDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const rf = path.join(this.runsDir, ent.name, 'run.json');
        if (!fs.existsSync(rf)) continue;
        try {
          const parsed = JSON.parse(fs.readFileSync(rf, 'utf8')) as CockpitRunRecord;
          if (parsed && parsed.runId) this.runs.set(parsed.runId, parsed);
        } catch (e) {
          console.warn(`[cockpit-runs] 忽略损坏的 run.json (${ent.name})：`, (e as Error).message);
        }
      }
    }

    // 2) Step A: Inspect claims/ (distinguish slot-* vs catchup-*)
    const orphanedSlots: OrphanedSlotClaim[] = [];
    if (fs.existsSync(this.claimsDir)) {
      for (const ent of fs.readdirSync(this.claimsDir, { withFileTypes: true })) {
        if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
        const full = path.join(this.claimsDir, ent.name);
        const isCatchup = ent.name.startsWith('catchup-');
        let rec: ClaimRecord | null = null;
        try {
          rec = JSON.parse(fs.readFileSync(full, 'utf8')) as ClaimRecord;
        } catch {
          rec = null;
        }
        if (isCatchup) {
          // Catchup claim without a corresponding run.json -> never started -> delete to allow retry!
          if (!rec || !rec.runId || !this.runs.has(rec.runId)) {
            try { fs.unlinkSync(full); } catch { /* ignore */ }
          }
          continue;
        }
        // Scheduled slot claim
        if (rec && rec.state === 'orphaned_missed') continue;
        if (!rec || !rec.runId || !this.runs.has(rec.runId)) {
          if (rec && rec.scheduleId && rec.slotKey) {
            orphanedSlots.push({ scheduleId: rec.scheduleId, slotKey: rec.slotKey, slotAt: rec.slotAt || curNow });
            try {
              atomicWriteJsonFile(full, { ...rec, state: 'orphaned_missed' });
            } catch { /* ignore */ }
          } else {
            try { fs.unlinkSync(full); } catch { /* ignore */ }
          }
        }
      }
    }

    // 3) Step B: Reconcile locks/ and runs/ using the exhaustive 4-cell matrix
    const handledRunIds = new Set<string>();
    const allLocks: PersistedRepoLock[] = this.locks.listLocks();
    for (const lock of allLocks) {
      const run = this.runs.get(lock.runId);

      // Cell 4: Associated run is already in an auto-unlockable terminal state
      if (run && AUTO_UNLOCKABLE_TERMINAL_STATUSES.has(run.status)) {
        this.locks.releaseExclusiveLock(lock.lockKey);
        continue;
      }

      // Cell 1: preparing + awaiting_approval (nonce unconsumed) -> child never spawned -> auto-unlock & clean leftover snapshots
      if (lock.phase === 'preparing' && run && run.status === 'awaiting_approval' && run.approval?.status === 'pending') {
        this.cleanupLeftoverSnapshots(run.runId);
        this.locks.releaseExclusiveLock(lock.lockKey);
        continue;
      }

      // Cell 2: preparing + claimed/approved_executing with NO pid/startedAt -> crashed before spawn() -> fail run & auto-unlock
      if (
        lock.phase === 'preparing' &&
        run &&
        (run.status === 'claimed' || run.status === 'approved_executing') &&
        run.pid === undefined &&
        run.startedAt === undefined
      ) {
        this.cleanupLeftoverSnapshots(run.runId);
        run.status = 'failed';
        run.errorCode = 'aborted_before_spawn';
        run.error = '服务在启动子进程前重启，锁已安全释放，可重新发车或补跑';
        run.finishedAt = curNow;
        this.saveRun(run);
        handledRunIds.add(run.runId);
        this.locks.releaseExclusiveLock(lock.lockKey);
        continue;
      }

      // Cell 3: running phase, OR run already has pid/startedAt and is non-terminal, OR completely orphaned lock -> TAINTED + STALLED
      this.locks.markLockTainted(
        lock.lockKey,
        '服务在独占运行结束前重启，旧子进程可能仍在运行，请人工核查后释放',
      );
      if (run && (run.status === 'claimed' || run.status === 'running' || run.status === 'approved_executing')) {
        run.status = 'stalled';
        run.errorCode = 'restarted_while_locked';
        run.error = '服务在独占写运行结束前重启，旧子进程可能仍在运行，仓库锁已保持污染状态，请人工核查后释放';
        run.finishedAt = curNow;
        this.saveRun(run);
        handledRunIds.add(run.runId);
      }
    }

    // Reconcile remaining runs without locks (and awaiting_approval integrity)
    for (const run of this.runs.values()) {
      if (handledRunIds.has(run.runId)) continue;
      if (run.status === 'claimed' || run.status === 'running' || run.status === 'approved_executing') {
        // cli_session runs follow their linked Task/Session via reconcileCliSessionRuns rather than being falsely marked unknown_outcome on restart
        if (run.kind === 'cli_session' && run.linkedTaskId) {
          continue;
        }
        if (run.lockMode === 'exclusive') {
          run.status = 'stalled';
          run.errorCode = 'restarted_while_running';
          run.error = '服务在独占写运行结束前重启，状态已收敛为 stalled，绝不自动重跑';
        } else {
          run.status = 'unknown_outcome';
          run.errorCode = 'restarted_while_running';
          run.error = '服务在运行结束前重启，结果未知，请人工核查后决定是否补跑';
        }
        run.finishedAt = curNow;
        this.saveRun(run);
        continue;
      }
      if (run.status === 'awaiting_approval' && run.approval && run.approval.status === 'pending') {
        this.revalidatePendingApprovalOnStartup(run, cfg, curNow);
      }
    }

    // 4) Step C: Recover idempotency/ (in_progress -> unknown_outcome) + 14-day retention cleanup
    this.recoverAndPruneIdempotency(curNow);
    this.pruneOldClaims(curNow);

    return { orphanedSlots };
  }

  private cleanupLeftoverSnapshots(runId: string): void {
    const dir = this.runDir(runId);
    if (!fs.existsSync(dir)) return;
    try {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.isDirectory() && ent.name.startsWith('approved-snapshot-')) {
          removeDirForceSafe(path.join(dir, ent.name));
        }
      }
    } catch { /* ignore */ }
  }

  private revalidatePendingApprovalOnStartup(run: CockpitRunRecord, cfg: LoadedCockpitConfig, curNow: number): void {
    const a = run.approval!;
    if (curNow > a.expiresAt) {
      a.status = 'expired';
      delete a.nonce;
      run.status = 'expired';
      run.finishedAt = curNow;
      this.saveRun(run);
      return;
    }
    const actionPb = cfg.playbooksById.get(a.actionPlaybookId);
    if (!actionPb || actionPb.kind !== 'script' || actionPb.actionSpecSha256 !== a.actionSpecSha256) {
      a.status = 'invalidated';
      a.invalidReason = '收尾剧本配置已变更或失效';
      delete a.nonce;
      run.status = 'invalidated';
      run.finishedAt = curNow;
      this.saveRun(run);
      return;
    }
    try {
      const live = readBoundedArtifacts(
        this.artifactsDir(run.runId),
        a.artifacts.map(x => ({ id: x.id, label: x.label, relPath: x.relPath })),
      );
      if (live.contentSha256 !== a.contentSha256) {
        a.status = 'invalidated';
        a.invalidReason = '底层产物内容已变化';
        delete a.nonce;
        run.status = 'invalidated';
        run.finishedAt = curNow;
        this.saveRun(run);
      }
    } catch {
      a.status = 'invalidated';
      a.invalidReason = '底层产物缺失或不可读';
      delete a.nonce;
      run.status = 'invalidated';
      run.finishedAt = curNow;
      this.saveRun(run);
    }
  }

  private recoverAndPruneIdempotency(curNow: number): void {
    if (!fs.existsSync(this.idempotencyDir)) return;
    const completedFiles: Array<{ file: string; ts: number }> = [];
    for (const ent of fs.readdirSync(this.idempotencyDir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
      const full = path.join(this.idempotencyDir, ent.name);
      try {
        const rec = JSON.parse(fs.readFileSync(full, 'utf8')) as IdempotencyRecord;
        if (rec.state === 'in_progress') {
          rec.state = 'unknown_outcome';
          rec.updatedAt = curNow;
          atomicWriteJsonFile(full, rec);
        } else if (rec.state === 'completed') {
          completedFiles.push({ file: full, ts: rec.updatedAt || rec.createdAt || 0 });
        }
      } catch {
        // Leave corrupt files as unknown_outcome sentinel on next read or clean if old
      }
    }
    completedFiles.sort((a, b) => b.ts - a.ts);
    for (let i = 0; i < completedFiles.length; i++) {
      const item = completedFiles[i];
      if (i >= MAX_RETAINED_IDEMPOTENCY || curNow - item.ts > RETENTION_MS) {
        try { fs.unlinkSync(item.file); } catch { /* ignore */ }
      }
    }
  }

  private pruneOldClaims(curNow: number): void {
    if (!fs.existsSync(this.claimsDir)) return;
    for (const ent of fs.readdirSync(this.claimsDir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
      const full = path.join(this.claimsDir, ent.name);
      try {
        const rec = JSON.parse(fs.readFileSync(full, 'utf8')) as ClaimRecord;
        if (rec.state === 'orphaned_missed') continue;
        if (curNow - (rec.createdAt || 0) > RETENTION_MS) {
          fs.unlinkSync(full);
        }
      } catch { /* ignore */ }
    }
  }

  // ---- Script lock target resolution ----

  resolveLockTargetPath(
    pb: Pick<CockpitPlaybookConfig, 'lockMode' | 'lockTarget' | 'cwd' | 'id'>,
    params: Record<string, unknown>,
  ): { lockKey?: string; label?: string } {
    if (pb.lockMode !== 'exclusive') return {};
    const target = pb.lockTarget;
    let dir: string | undefined;
    let label: string | undefined;
    if (target === 'cwd') {
      dir = pb.cwd;
      label = pb.cwd ? path.basename(pb.cwd) : pb.id;
    } else if (target === 'param:projectId') {
      const pid = typeof params.projectId === 'string' ? params.projectId : '';
      const proj = this.getProjects().find(p => p.id === pid);
      if (!proj) throw new CockpitRunError(400, `独占剧本 ${pb.id} 引用的项目不存在：${pid}`, 'invalid-project');
      dir = proj.path;
      label = proj.name;
    } else if (target && typeof target === 'object' && target.path) {
      dir = target.path;
      label = path.basename(target.path);
    }
    if (!dir) {
      throw new CockpitRunError(400, `独占剧本 ${pb.id} 无法解析目标锁路径`, 'invalid-lock-target');
    }
    return { lockKey: this.locks.resolveRepoKey(dir), label };
  }

  // ---- Execute deterministic script run (direct trigger / schedule / catchup) ----

  startScriptRun(opts: {
    playbook: CockpitPlaybookConfig;
    params: Record<string, unknown>;
    trigger: CockpitRunRecord['trigger'];
    origin?: CockpitRunOrigin;
    actionKey?: string;
    runId?: string;
  }): CockpitRunRecord {
    const { playbook, params, trigger } = opts;
    if (playbook.kind !== 'script' || !playbook.command?.length) {
      throw new CockpitRunError(400, `剧本 ${playbook.id} 不是可执行脚本`, 'invalid-playbook');
    }
    const runId = opts.runId ?? `run_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
    const { lockKey, label } = this.resolveLockTargetPath(playbook, params);

    // Synchronous atomic resource acquisition
    if (playbook.lockMode === 'exclusive') {
      this.locks.tryAcquireExclusiveLock({ lockKey: lockKey!, runId, label, now: this.now() });
    } else {
      if (!this.locks.tryAcquireGlobalSlot(runId)) {
        throw new CockpitRunError(409, '全局后台脚本槽位正忙，请稍后重试', 'runner-busy');
      }
    }

    const projectId = typeof params.projectId === 'string' ? params.projectId : undefined;
    const run: CockpitRunRecord = {
      version: 1,
      runId,
      playbookId: playbook.id,
      playbookName: playbook.name,
      kind: 'script',
      riskLevel: playbook.riskLevel,
      lockMode: playbook.lockMode,
      trigger,
      ...(opts.origin ? { origin: opts.origin } : {}),
      ...(opts.actionKey ? { actionKey: opts.actionKey } : {}),
      params,
      groupId: playbook.groupId,
      ...(projectId ? { projectId } : {}),
      ...(lockKey ? { canonicalLockKey: lockKey } : {}),
      status: 'claimed',
      createdAt: this.now(),
    };

    try {
      fs.mkdirSync(this.artifactsDir(runId), { recursive: true });
      this.saveRun(run);
      // MUST promote lock to 'running' BEFORE spawn() on EVERY exclusive launch path!
      if (playbook.lockMode === 'exclusive' && lockKey) {
        this.locks.promoteLockToRunning(lockKey, runId, { startedAt: this.now() });
      }
    } catch (e) {
      if (playbook.lockMode === 'exclusive' && lockKey) this.locks.releaseExclusiveLock(lockKey, runId);
      else this.locks.releaseGlobalSlot(runId);
      throw e;
    }

    const envExtra: Record<string, string> = {
      SHOAL_RUN_ID: runId,
      SHOAL_RUN_DIR: this.runDir(runId),
      SHOAL_ARTIFACTS_DIR: this.artifactsDir(runId),
      SHOAL_RUN_PARAMS_JSON: JSON.stringify(params),
    };

    this.launchScriptProcess({
      run,
      command: playbook.command,
      cwd: playbook.cwd,
      timeoutMs: playbook.timeoutMs,
      lockKey: playbook.lockMode === 'exclusive' ? lockKey : undefined,
      envExtra,
      isApprovalFollowup: false,
    });

    return run;
  }

  // ---- Approval decision (sync critical section: lock -> bounded check -> snapshot -> consume nonce -> 202) ----

  decideApproval(opts: {
    approvalId: string;
    decision: 'approve' | 'reject';
    runId: string;
    version: number;
    contentSha256: string;
    nonce: string;
    note?: string;
    actorId: string;
    source: 'desktop' | 'mobile';
  }): { statusCode: 200 | 202; run: CockpitRunRecord } {
    const found = this.findApproval(opts.approvalId);
    if (!found) throw new CockpitRunError(404, '审批卡不存在', 'approval-not-found');
    const { run, approval } = found;
    const curNow = this.now();

    if (run.runId !== opts.runId || approval.status !== 'pending' || run.status !== 'awaiting_approval') {
      throw new CockpitRunError(409, '该审批卡状态已变化或已处理', 'approval-stale');
    }
    if (opts.version !== approval.version || !approval.nonce || !timingSafeStrEqual(opts.nonce, approval.nonce)) {
      throw new CockpitRunError(409, '审批卡版本或一次性校验码不匹配', 'approval-nonce-mismatch');
    }
    if (curNow > approval.expiresAt) {
      approval.status = 'expired';
      delete approval.nonce;
      run.status = 'expired';
      run.finishedAt = curNow;
      this.saveRun(run);
      this.appendAudit({
        actor: opts.actorId,
        source: opts.source,
        action: 'approval_expired',
        ok: false,
        code: 'approval-expired',
        runId: run.runId,
        approvalId: approval.approvalId,
      });
      throw new CockpitRunError(409, '审批卡已超过有效期，已自动作废', 'approval-expired');
    }

    // Always re-check live playbook allowMobileApprove permission on mobile before reject/approve
    const cfg = this.getConfig();
    const actionPb = cfg.playbooksById.get(approval.actionPlaybookId);
    if (opts.source === 'mobile') {
      const liveAllowMobile = actionPb ? actionPb.allowMobileApprove : approval.allowMobileApprove;
      if (!liveAllowMobile) {
        throw new CockpitRunError(403, '该审批动作仅允许在桌面端批准', 'approval-desktop-only');
      }
    }

    if (opts.decision === 'reject') {
      approval.status = 'rejected';
      approval.decidedAt = curNow;
      approval.decidedBy = opts.actorId;
      if (opts.note) approval.decisionNote = opts.note.slice(0, 300);
      delete approval.nonce;
      run.status = 'rejected';
      run.finishedAt = curNow;
      this.saveRun(run);
      this.appendAudit({
        actor: opts.actorId,
        source: opts.source,
        action: 'approval_rejected',
        ok: true,
        runId: run.runId,
        approvalId: approval.approvalId,
      });
      return { statusCode: 200, run };
    }

    // ---- Approve branch ----
    // Step 1: Verify live action playbook definition fingerprint (anti hot-reload swap)
    if (!actionPb || actionPb.kind !== 'script' || !actionPb.command?.length || actionPb.actionSpecSha256 !== approval.actionSpecSha256) {
      approval.status = 'invalidated';
      approval.invalidReason = '收尾剧本配置已被修改、禁用或删除，审批已作废';
      delete approval.nonce;
      run.status = 'invalidated';
      run.finishedAt = curNow;
      this.saveRun(run);
      this.appendAudit({
        actor: opts.actorId,
        source: opts.source,
        action: 'approval_invalidated_action_changed',
        ok: false,
        code: 'approval-action-changed',
        runId: run.runId,
        approvalId: approval.approvalId,
      });
      throw new CockpitRunError(409, '收尾剧本定义已变更，本次审批已作废，请重新生成审阅', 'approval-action-changed');
    }

    // Step 2: Acquire global slot + persistent exclusive lock (phase: 'preparing') BEFORE consuming nonce!
    const { lockKey, label } = this.resolveLockTargetPath(actionPb, approval.validatedActionParams);
    if (actionPb.lockMode === 'exclusive') {
      this.locks.tryAcquireExclusiveLock({ lockKey: lockKey!, runId: run.runId, label, now: curNow });
    } else if (!this.locks.tryAcquireGlobalSlot(run.runId)) {
      throw new CockpitRunError(409, '全局后台脚本槽位正忙，请稍后重试', 'runner-busy');
    }

    const rollbackLock = () => {
      if (actionPb.lockMode === 'exclusive' && lockKey) this.locks.releaseExclusiveLock(lockKey, run.runId);
      else this.locks.releaseGlobalSlot(run.runId);
    };

    // Step 3: Bounded real-time artifact integrity check (read verified bytes into memory Buffers)
    let verifiedBuffers: Map<string, Buffer>;
    let verifiedArtifacts: CockpitApprovalArtifact[];
    try {
      const live = readBoundedArtifacts(
        this.artifactsDir(run.runId),
        approval.artifacts.map(x => ({ id: x.id, label: x.label, relPath: x.relPath })),
      );
      if (live.contentSha256 !== approval.contentSha256 || opts.contentSha256 !== approval.contentSha256) {
        throw new CockpitRunError(409, '产物内容已变化，本次审批已作废，请重新生成并审阅', 'artifact-tampered');
      }
      verifiedBuffers = live.buffers;
      verifiedArtifacts = live.artifacts;
    } catch (e) {
      rollbackLock();
      const err = e as CockpitRunError;
      if (err.code === 'artifact-tampered' || err.code === 'invalid-artifact-path' || err.code === 'artifact-limit-exceeded') {
        approval.status = 'invalidated';
        approval.invalidReason = err.message;
        delete approval.nonce;
        run.status = 'invalidated';
        run.finishedAt = curNow;
        this.saveRun(run);
        this.appendAudit({
          actor: opts.actorId,
          source: opts.source,
          action: 'approval_invalidated_tampered',
          ok: false,
          code: 'artifact-tampered',
          runId: run.runId,
          approvalId: approval.approvalId,
        });
      }
      throw e;
    }

    // Step 4: Freeze immutable artifact snapshot + immutable action snapshot (rollback lock on I/O error)
    const actionSnapshot: CockpitApprovedActionSnapshot = {
      playbookId: actionPb.id,
      command: [...actionPb.command],
      ...(actionPb.cwd ? { cwd: actionPb.cwd } : {}),
      riskLevel: actionPb.riskLevel,
      allowMobileApprove: actionPb.allowMobileApprove,
      lockMode: actionPb.lockMode,
      ...(actionPb.lockTarget ? { lockTarget: actionPb.lockTarget } : {}),
      timeoutMs: actionPb.timeoutMs,
      validatedParams: { ...approval.validatedActionParams },
      actionSpecSha256: actionPb.actionSpecSha256,
    };

    const snapshotDirRel = `approved-snapshot-${approval.approvalId}`;
    const snapshotDirAbs = path.join(this.runDir(run.runId), snapshotDirRel);
    const manifestPath = path.join(snapshotDirAbs, 'manifest.json');
    try {
      removeDirForceSafe(snapshotDirAbs);
      fs.mkdirSync(snapshotDirAbs, { recursive: true });
      for (const [relPath, buf] of verifiedBuffers) {
        const dest = path.join(snapshotDirAbs, relPath);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, buf);
      }
      const manifest = {
        version: 1,
        runId: run.runId,
        approvalId: approval.approvalId,
        contentSha256: approval.contentSha256,
        artifacts: verifiedArtifacts.map(a => ({ id: a.id, label: a.label, relPath: a.relPath, sha256: a.sha256, sizeBytes: a.sizeBytes })),
        approvedActionSnapshot: actionSnapshot,
        approvedAt: curNow,
      };
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
      makeReadOnlyRecursive(snapshotDirAbs);
    } catch (e) {
      removeDirForceSafe(snapshotDirAbs);
      rollbackLock();
      throw new CockpitRunError(500, `写入不可变审批快照失败：${(e as Error).message}`, 'snapshot-write-failed');
    }

    // Step 5: Consume nonce, persist approved_executing, promote lock to running BEFORE spawn, launch frozen actionSnapshot
    approval.status = 'approved';
    approval.decidedAt = curNow;
    approval.decidedBy = opts.actorId;
    if (opts.note) approval.decisionNote = opts.note.slice(0, 300);
    approval.approvedActionSnapshot = actionSnapshot;
    approval.snapshotDirRel = snapshotDirRel;
    delete approval.nonce;

    run.status = 'approved_executing';
    run.lockMode = actionSnapshot.lockMode;
    if (lockKey) run.canonicalLockKey = lockKey;
    this.saveRun(run);

    if (actionSnapshot.lockMode === 'exclusive' && lockKey) {
      this.locks.promoteLockToRunning(lockKey, run.runId, { startedAt: curNow });
    }

    this.appendAudit({
      actor: opts.actorId,
      source: opts.source,
      action: 'approval_approved',
      ok: true,
      runId: run.runId,
      approvalId: approval.approvalId,
      playbookId: actionSnapshot.playbookId,
    });

    this.launchScriptProcess({
      run,
      command: actionSnapshot.command,
      cwd: actionSnapshot.cwd,
      timeoutMs: actionSnapshot.timeoutMs,
      lockKey: actionSnapshot.lockMode === 'exclusive' ? lockKey : undefined,
      envExtra: {
        SHOAL_RUN_ID: run.runId,
        SHOAL_RUN_DIR: this.runDir(run.runId),
        SHOAL_APPROVED_ARTIFACTS_DIR: snapshotDirAbs,
        SHOAL_APPROVED_MANIFEST_JSON: manifestPath,
        SHOAL_RUN_PARAMS_JSON: JSON.stringify(actionSnapshot.validatedParams),
      },
      isApprovalFollowup: true,
    });

    return { statusCode: 202, run };
  }

  // ---- Child process runner with unified exit confirmation BEFORE unlocking ----

  private launchScriptProcess(opts: {
    run: CockpitRunRecord;
    command: string[];
    cwd?: string;
    timeoutMs: number;
    lockKey?: string;
    envExtra: Record<string, string>;
    isApprovalFollowup: boolean;
  }): void {
    const { run, command, cwd, timeoutMs, lockKey, envExtra, isApprovalFollowup } = opts;
    const [file, ...args] = command;
    const detachedPosix = process.platform !== 'win32';
    const startTs = this.now();

    let child: ChildProcess;
    try {
      child = spawn(file, args, {
        cwd,
        shell: false,
        windowsHide: true,
        detached: detachedPosix,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...envExtra },
      });
    } catch (e) {
      run.status = 'failed';
      run.errorCode = 'spawn-failed';
      run.error = `无法启动脚本进程：${(e as Error).message}`;
      run.finishedAt = this.now();
      this.saveRun(run);
      if (lockKey) this.locks.releaseExclusiveLock(lockKey, run.runId);
      else this.locks.releaseGlobalSlot(run.runId);
      return;
    }

    run.status = isApprovalFollowup ? 'approved_executing' : 'running';
    run.startedAt = startTs;
    if (child.pid) {
      run.pid = child.pid;
      if (detachedPosix) run.pgid = child.pid;
      if (lockKey) this.locks.promoteLockToRunning(lockKey, run.runId, { pid: child.pid, pgid: detachedPosix ? child.pid : undefined, startedAt: startTs });
    }
    this.saveRun(run);
    this.activeChildren.set(run.runId, { child, lockKey });

    let stdoutBytes = 0;
    const stdoutChunks: Buffer[] = [];
    let stderrBytes = 0;
    const stderrChunks: Buffer[] = [];
    let closed = false;
    let timedOut = false;
    let spawnError: Error | null = null;
    let exitCode: number | null = null;
    const closeWaiters: Array<() => void> = [];

    const waitChildClose = (ms: number): Promise<boolean> => {
      if (closed) return Promise.resolve(true);
      return new Promise(resolve => {
        const t = setTimeout(() => {
          const i = closeWaiters.indexOf(onDone);
          if (i >= 0) closeWaiters.splice(i, 1);
          resolve(closed);
        }, ms);
        t.unref?.();
        const onDone = () => {
          clearTimeout(t);
          resolve(true);
        };
        closeWaiters.push(onDone);
      });
    };

    const markClosed = () => {
      if (closed) return;
      closed = true;
      for (const fn of closeWaiters.splice(0)) fn();
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes < MAX_RUN_STDOUT_BYTES) {
        const take = chunk.subarray(0, MAX_RUN_STDOUT_BYTES - stdoutBytes);
        stdoutChunks.push(take);
        stdoutBytes += take.length;
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes < MAX_RUN_STDERR_BYTES) {
        const take = chunk.subarray(0, MAX_RUN_STDERR_BYTES - stderrBytes);
        stderrChunks.push(take);
        stderrBytes += take.length;
      }
    });

    let finalizing = false;
    const finalize = async (forceKill: boolean) => {
      if (finalizing) return;
      finalizing = true;
      clearTimeout(timer);

      const pid = child.pid ?? 0;
      // UNIFIED EXIT CONFIRMATION BEFORE WRITING UNLOCKABLE TERMINAL STATUS OR DELETING LOCK!
      const confirm =
        pid > 0 && (lockKey || forceKill)
          ? await confirmProcessTreeExited({
              child,
              pid,
              detachedPosix,
              childClosed: () => closed,
              waitChildClose,
              forceKill,
            })
          : { confirmed: true };

      this.activeChildren.delete(run.runId);
      const stdoutText = Buffer.concat(stdoutChunks).toString('utf8');
      const stderrText = Buffer.concat(stderrChunks).toString('utf8');
      try {
        fs.mkdirSync(this.runDir(run.runId), { recursive: true });
        fs.writeFileSync(path.join(this.runDir(run.runId), 'stdout.log'), stdoutText, 'utf8');
        fs.writeFileSync(path.join(this.runDir(run.runId), 'stderr.log'), stderrText, 'utf8');
      } catch { /* ignore log write errors */ }

      const finishTs = this.now();
      run.exitCode = exitCode;
      run.finishedAt = finishTs;

      if (!confirm.confirmed) {
        // Process tree exit NOT confirmed -> keep lock TAINTED, mark run STALLED, never write unlockable terminal status!
        run.status = 'stalled';
        run.errorCode = 'process-tree-not-exited';
        run.error = confirm.reason || '未能确认子进程树彻底退出，锁已保持污染状态';
        if (lockKey) this.locks.markLockTainted(lockKey, run.error, run.runId);
        else this.locks.releaseGlobalSlot(run.runId);
        this.saveRun(run);
        this.onNotifyRunFinished?.(run);
        return;
      }

      // Process tree confirmed exited -> safe to write terminal status FIRST, then delete lock!
      if (timedOut) {
        run.status = 'timed_out';
        run.errorCode = 'timeout';
        run.error = `脚本执行超过 ${Math.round(timeoutMs / 1000)}s 已强杀终止`;
      } else if (spawnError) {
        run.status = 'failed';
        run.errorCode = 'spawn-error';
        run.error = `脚本进程错误：${spawnError.message}`;
      } else if (exitCode !== 0) {
        run.status = 'failed';
        run.errorCode = 'nonzero-exit';
        const tail = stderrText.trim().split(/\r?\n/).slice(-2).join(' | ');
        run.error = `脚本退出码 ${exitCode ?? 'null'}${tail ? `：${tail.slice(0, 300)}` : ''}`;
      } else {
        this.applySuccessfulScriptOutput(run, stdoutText, isApprovalFollowup);
      }

      this.saveRun(run);
      if (lockKey) this.locks.releaseExclusiveLock(lockKey, run.runId);
      else this.locks.releaseGlobalSlot(run.runId);

      if (run.status === 'awaiting_approval') {
        this.onNotifyApproval?.(run);
      } else {
        this.onNotifyRunFinished?.(run);
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      void finalize(true);
    }, timeoutMs);
    timer.unref?.();

    child.on('error', e => {
      spawnError = e;
      markClosed();
      void finalize(false);
    });

    child.on('close', code => {
      exitCode = code;
      markClosed();
      void finalize(false);
    });
  }

  private applySuccessfulScriptOutput(run: CockpitRunRecord, stdoutText: string, isApprovalFollowup: boolean): void {
    const trimmed = stdoutText.trim();
    if (!trimmed) {
      run.status = 'succeeded';
      run.summary = isApprovalFollowup ? '审批收尾脚本执行成功' : '脚本执行完成';
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // Plain text summary allowed when script does not emit structured approval/cards
      run.status = 'succeeded';
      run.summary = trimmed.slice(0, 400);
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      run.status = 'succeeded';
      run.summary = trimmed.slice(0, 400);
      return;
    }
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.summary === 'string' && obj.summary.trim()) {
      run.summary = obj.summary.trim().slice(0, 600);
    }
    if (obj.cards !== undefined) {
      try {
        run.cards = sanitizeCardInputList(obj.cards).cards;
      } catch (e) {
        run.status = 'failed';
        run.errorCode = 'invalid-output-cards';
        run.error = `脚本产出卡片格式不合法：${(e as Error).message}`;
        return;
      }
    }
    if (!isApprovalFollowup && obj.approvalRequest && typeof obj.approvalRequest === 'object' && !Array.isArray(obj.approvalRequest)) {
      try {
        const approval = this.issueApprovalCard(run, obj.approvalRequest as Record<string, unknown>);
        run.approval = approval;
        run.status = 'awaiting_approval';
        run.finishedAt = undefined;
        return;
      } catch (e) {
        const err = e as Error & { code?: string };
        run.status = 'failed';
        run.errorCode = err.code || 'invalid-approval-request';
        run.error = `签发审批卡失败：${err.message}`;
        return;
      }
    }
    run.status = 'succeeded';
    if (!run.summary) run.summary = isApprovalFollowup ? '审批收尾脚本执行成功' : '脚本执行完成';
  }

  private issueApprovalCard(run: CockpitRunRecord, req: Record<string, unknown>): CockpitApprovalRecord {
    const actionPlaybookId = typeof req.actionPlaybookId === 'string' ? req.actionPlaybookId.trim() : '';
    const cfg = this.getConfig();
    const actionPb = cfg.playbooksById.get(actionPlaybookId);
    if (!actionPb || actionPb.kind !== 'script' || !actionPb.command?.length) {
      throw new CockpitRunError(400, `审批卡引用的收尾剧本无效或未注册：${actionPlaybookId}`, 'invalid-action-playbook');
    }
    const validProjectIds = new Set(this.getProjects().map(p => p.id));
    let validatedActionParams: Record<string, unknown>;
    try {
      validatedActionParams = validatePlaybookParams(actionPb, req.actionParams ?? {}, validProjectIds);
    } catch (e) {
      if (e instanceof CockpitConfigError) {
        throw new CockpitRunError(400, `审批收尾参数校验失败：${e.message}`, e.code);
      }
      throw e;
    }
    // Validate lock target resolves cleanly at issuance time
    this.resolveLockTargetPath(actionPb, validatedActionParams);

    const rawArts = Array.isArray(req.artifacts) ? (req.artifacts as Array<{ id: string; label: string; relPath: string }>) : [];
    const { artifacts, contentSha256 } = readBoundedArtifacts(this.artifactsDir(run.runId), rawArts);

    const title = typeof req.title === 'string' && req.title.trim() ? req.title.trim().slice(0, 140) : `${actionPb.name} · 待审批`;
    const summary = typeof req.summary === 'string' ? req.summary.trim().slice(0, 600) : actionPb.description;
    const targetLabel = typeof req.targetLabel === 'string' && req.targetLabel.trim() ? req.targetLabel.trim().slice(0, 120) : undefined;
    const ttlSecRaw = typeof req.ttlSec === 'number' && Number.isFinite(req.ttlSec) ? req.ttlSec : 900;
    const ttlSec = Math.max(60, Math.min(3600, Math.round(ttlSecRaw)));
    const createdAt = this.now();

    return {
      approvalId: `apr_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`,
      runId: run.runId,
      version: 1,
      status: 'pending',
      // Forced from server-side playbook config (never trusted from script self-claim)
      riskLevel: actionPb.riskLevel,
      allowMobileApprove: actionPb.allowMobileApprove,
      title,
      summary,
      ...(targetLabel ? { targetLabel } : {}),
      artifacts,
      contentSha256,
      actionPlaybookId: actionPb.id,
      actionSpecSha256: computeActionSpecSha256(actionPb),
      validatedActionParams,
      nonce: crypto.randomBytes(32).toString('hex'),
      createdAt,
      expiresAt: createdAt + ttlSec * 1000,
    };
  }

  // ---- Manual resolution for unknown_outcome / stalled ----

  resolveRun(opts: { runId: string; actorId: string; note: string; releaseTaintedLock?: boolean }): CockpitRunRecord {
    const run = this.runs.get(opts.runId);
    if (!run) throw new CockpitRunError(404, 'Run 不存在', 'run-not-found');
    if (run.status !== 'unknown_outcome' && run.status !== 'stalled') {
      throw new CockpitRunError(409, `当前状态 ${run.status} 无需人工核查解除`, 'run-not-resolvable');
    }
    if (this.isManagedRunActive(run.runId)) {
      throw new CockpitRunError(409, '该 Run 关联的子进程仍在运行，无法标定解除', 'run-active');
    }
    let releasedLock = false;
    if (opts.releaseTaintedLock) {
      const lock = this.locks.getLockByRunId(run.runId);
      if (lock) {
        this.locks.forceReleaseLockByHash(lock.lockKeyHash, id => this.isManagedRunActive(id));
        releasedLock = true;
      }
    }
    run.status = 'failed';
    run.resolution = {
      resolvedAt: this.now(),
      actorId: opts.actorId,
      note: (opts.note || '人工核查已确认').slice(0, 300),
      ...(releasedLock ? { releasedLock: true } : {}),
    };
    this.saveRun(run);
    this.appendAudit({
      actor: opts.actorId,
      source: 'desktop',
      action: 'run_resolved',
      ok: true,
      runId: run.runId,
      detail: releasedLock ? 'released_tainted_lock' : undefined,
    });
    return run;
  }

  async shutdown(): Promise<void> {
    const pending: Promise<void>[] = [];
    for (const [runId, { child, lockKey }] of [...this.activeChildren]) {
      const pid = child.pid ?? 0;
      const detachedPosix = process.platform !== 'win32';
      pending.push(
        confirmProcessTreeExited({
          child,
          pid,
          detachedPosix,
          childClosed: () => child.exitCode !== null || child.signalCode !== null,
          waitChildClose: ms =>
            new Promise(resolve => {
              if (child.exitCode !== null || child.signalCode !== null) return resolve(true);
              const t = setTimeout(() => resolve(false), ms);
              t.unref?.();
              child.once('close', () => {
                clearTimeout(t);
                resolve(true);
              });
            }),
          forceKill: true,
          confirmTimeoutMs: 3000,
        }).then(res => {
          const run = this.runs.get(runId);
          if (!res.confirmed && lockKey) {
            this.locks.markLockTainted(lockKey, '服务关闭时未能确认子进程退出', runId);
          } else if (res.confirmed) {
            if (run && (run.status === 'running' || run.status === 'approved_executing')) {
              run.status = 'failed';
              run.errorCode = 'server-shutdown';
              run.error = '服务关闭中止了运行中的脚本';
              run.finishedAt = this.now();
              this.saveRun(run);
            }
            if (lockKey) this.locks.releaseExclusiveLock(lockKey, runId);
            else this.locks.releaseGlobalSlot(runId);
          }
        }),
      );
    }
    await Promise.allSettled(pending);
  }
}
