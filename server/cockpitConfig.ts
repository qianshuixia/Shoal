import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AgentKind,
  CockpitLockMode,
  CockpitLockTarget,
  CockpitPlaybookParamSchema,
  CockpitPlaybookQuotaGuard,
  CockpitPlaybookView,
  CockpitPluginIcon,
  CockpitProjectGroup,
  CockpitProjectGroupLink,
  CockpitRegistryProjectView,
  CockpitRiskLevel,
  Project,
} from '../shared/protocol.ts';
import { DEFAULT_JARVIS_CONFIG, parseJarvisConfig, type JarvisConfig } from './cockpitJarvisConfig.ts';
import { atomicWriteJsonFile } from './cockpitLock.ts';

export interface CockpitGroupRule {
  id: string;
  name: string;
  order: number;
  matchTypes?: string[];
  matchIds?: string[];
  matchPathPrefix?: string[];
}

export interface CockpitProjectsRegistryConfig {
  path: string;
  defaultGroup: { id: string; name: string; order: number };
  groups: CockpitGroupRule[];
}

export interface CockpitConnectorConfig {
  id: string;
  name: string;
  groupId: string;
  command: string[];
  cwd?: string;
  timeoutMs: number;
  maxOutputBytes: number;
  cacheTtlSec: number;
  enabled: boolean;
}

export interface CockpitPlaybookConfig {
  id: string;
  name: string;
  description: string;
  groupId: string;
  kind: 'script' | 'cli_session';
  riskLevel: CockpitRiskLevel;
  lockMode: CockpitLockMode;
  lockTarget?: CockpitLockTarget;
  approvalOnly: boolean;
  allowMobile: boolean;
  allowMobileApprove: boolean;
  command?: string[];
  cwd?: string;
  timeoutMs: number;
  agent?: AgentKind;
  model?: string;
  promptTemplate?: string;
  quotaGuard?: CockpitPlaybookQuotaGuard;
  paramsSchema: CockpitPlaybookParamSchema[];
  actionSpecSha256: string;
}

export interface CockpitScheduleConfig {
  id: string;
  name: string;
  cron: string;
  playbookId: string;
  params: Record<string, unknown>;
  misfirePolicy: 'skip';
  graceWindowSec: number;
  notifyOnSuccess: boolean;
  enabled: boolean;
}

export interface CockpitServiceConfig {
  id: string;
  name: string;
  command: string[];
  cwd?: string;
  env?: Record<string, string>;
  healthUrl?: string;
  startupTimeoutMs: number;
  restartOnExit: boolean;
  startMode: 'eager' | 'on-demand';
  enabled: boolean;
  configHash: string;
}

export interface CockpitPluginConfig {
  id: string;
  name: string;
  shortName?: string; // tab label; falls back to name
  quiet?: boolean; // never shows a status dot or a count
  description?: string;
  icon: CockpitPluginIcon;
  order: number;
  url: string;
  origin: string;
  serviceId?: string;
  startMode: 'eager' | 'on-demand';
  enabled: boolean;
}

export interface RegistryProjectEntry {
  id: string;
  name: string;
  path: string;
  extraPaths: string[];
  group?: string;
  types: string[];
  stage?: string;
  domain?: string;
  docs: string[];
}

export interface CockpitCompiledMemoryConfig {
  dir: string;
  maxTotalBytes: number;
  enabled: boolean;
}

export interface CockpitAssistantConfig {
  name: string;
  briefingAgent: 'claude' | 'codex'; // strictly claude or codex (NEVER headless agy)
  briefingAiEnabled: boolean;
  ideaCaptureCommand?: string[];
  ideaCaptureCwd?: string;
}

export interface LoadedCompiledMemory {
  text: string;
  projectId?: string;
  files: string[];
  totalBytes: number;
  truncated: boolean;
  warnings: string[];
}

export interface LoadedCockpitConfig {
  configPath: string;
  hasCockpitConfig: boolean; // fail-closed: true whenever cockpit.json exists on disk (even if JSON is malformed)
  configError?: string;
  warnings: string[];
  timezone: string;
  projectsRegistry?: CockpitProjectsRegistryConfig;
  compiledMemory?: CockpitCompiledMemoryConfig;
  assistant: CockpitAssistantConfig;
  jarvis: JarvisConfig;
  registryProjects: RegistryProjectEntry[];
  aliasToPrimaryPath: Map<string, string>; // canonical extra_path -> canonical primary path
  pathToRegistryId: Map<string, string>; // canonical primary/extra path -> registry project.id
  connectors: CockpitConnectorConfig[];
  playbooks: CockpitPlaybookConfig[];
  playbooksById: Map<string, CockpitPlaybookConfig>;
  schedules: CockpitScheduleConfig[];
  schedulesById: Map<string, CockpitScheduleConfig>;
  services: CockpitServiceConfig[];
  plugins: CockpitPluginConfig[];
}

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const COMPILED_MEMORY_PROJECT_ID_RE = /^[a-z0-9-]+$/;
const COMPILED_MEMORY_FILENAME_RE = /^(?:global|project-[a-z0-9-]+)\.md$/;
const DEFAULT_GROUP = { id: 'ungrouped', name: '其他项目', order: 99 };
const DEFAULT_COMPILED_MEMORY_MAX_BYTES = 6144;
const MIN_COMPILED_MEMORY_MAX_BYTES = 512;
const MAX_COMPILED_MEMORY_MAX_BYTES = 16384;
const MAX_COMPILED_MEMORY_SINGLE_FILE_BYTES = 256 * 1024;
const DEFAULT_ASSISTANT_CONFIG: CockpitAssistantConfig = {
  name: '贾维斯',
  briefingAgent: 'claude',
  briefingAiEnabled: true,
};
const DEFAULT_CONNECTOR_TIMEOUT_MS = 30_000;
const MAX_CONNECTOR_TIMEOUT_MS = 120_000;
const DEFAULT_CONNECTOR_MAX_BYTES = 512 * 1024;
const MAX_CONNECTOR_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_CONNECTOR_CACHE_TTL_SEC = 300;
const DEFAULT_SCRIPT_TIMEOUT_MS = 60_000;
const MAX_SCRIPT_TIMEOUT_MS = 600_000;

export function canonicalPath(raw: string): string {
  let resolved = path.resolve(raw);
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {
    // Path may not exist yet or be offline; fall back to path.resolve
  }
  const clean = resolved.replace(/[\\/]+$/, '') || resolved;
  return process.platform === 'win32' ? clean.toLowerCase() : clean;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter(k => obj[k] !== undefined)
    .sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

export function sha256Hex(text: string | Buffer): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

export function computeActionSpecSha256(pb: {
  id: string;
  command?: string[];
  cwd?: string;
  riskLevel: CockpitRiskLevel;
  allowMobileApprove: boolean;
  lockMode: CockpitLockMode;
  lockTarget?: CockpitLockTarget;
  timeoutMs: number;
}): string {
  return sha256Hex(
    canonicalJson({
      id: pb.id,
      command: pb.command ?? [],
      cwd: pb.cwd ?? '',
      riskLevel: pb.riskLevel,
      allowMobileApprove: pb.allowMobileApprove,
      lockMode: pb.lockMode,
      lockTarget: pb.lockTarget ?? null,
      timeoutMs: pb.timeoutMs,
    }),
  );
}

// ---- Zero-dependency restricted YAML / JSON parser for external projects.yaml ----

function stripYamlComment(line: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < line.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
    } else {
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
        return line.slice(0, i).trimEnd();
      }
    }
  }
  return line.trimEnd();
}

function parseYamlScalar(raw: string): unknown {
  const s = raw.trim();
  if (!s || s === '~' || s === 'null') return null;
  if (s === 'true') return true;
  if (s === 'false') return false;
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    if (s.startsWith('"')) {
      try {
        return JSON.parse(s);
      } catch {
        return s.slice(1, -1);
      }
    }
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s);
  return s;
}

function parseYamlInlineArray(raw: string): unknown[] {
  const inner = raw.trim().slice(1, -1).trim();
  if (!inner) return [];
  const out: unknown[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < inner.length) {
        cur += ch + inner[++i];
        continue;
      }
      if (ch === quote) quote = null;
      cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === ',') {
      out.push(parseYamlScalar(cur));
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim() || inner.endsWith(',')) out.push(parseYamlScalar(cur));
  return out;
}

function parseYamlValue(raw: string): unknown {
  const s = raw.trim();
  if (s.startsWith('[') && s.endsWith(']')) return parseYamlInlineArray(s);
  return parseYamlScalar(s);
}

function splitKeyValue(text: string): { key: string; value: string } | null {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < text.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ':' && (i + 1 === text.length || text[i + 1] === ' ' || text[i + 1] === '\t')) {
      const key = text.slice(0, i).trim().replace(/^['"]|['"]$/g, '');
      const value = text.slice(i + 1).trim();
      return key ? { key, value } : null;
    }
  }
  return null;
}

/**
 * Parses either a JSON registry file or a restricted YAML registry (such as external projects.yaml files)
 * with zero third-party runtime dependencies.
 */
export function parseProjectsRegistryContent(raw: string, filePath: string): RegistryProjectEntry[] {
  const ext = path.extname(filePath).toLowerCase();
  let rawProjects: unknown[];

  if (ext === '.json') {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) rawProjects = parsed;
    else if (parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).projects)) {
      rawProjects = (parsed as Record<string, unknown>).projects as unknown[];
    } else {
      throw new Error('JSON 项目注册表必须包含 projects 数组');
    }
  } else {
    const lines = raw.replace(/^\uFEFF/, '').split(/\r?\n/);
    const projects: Record<string, unknown>[] = [];
    let inProjects = false;
    let projectsIndent = -1;
    let curItem: Record<string, unknown> | null = null;
    let itemBaseIndent = -1;
    let curListKey: string | null = null;
    let curListIndent = -1;

    for (let i = 0; i < lines.length; i++) {
      const stripped = stripYamlComment(lines[i]);
      if (!stripped.trim()) continue;
      const indent = stripped.length - stripped.trimStart().length;
      const content = stripped.trimStart();

      if (!inProjects) {
        if (indent === 0 && /^projects\s*:\s*$/.test(content)) {
          inProjects = true;
          projectsIndent = indent;
        }
        continue;
      }

      if (indent <= projectsIndent && !content.startsWith('-')) {
        // Reached next top-level key
        inProjects = false;
        curItem = null;
        curListKey = null;
        continue;
      }

      // Active block list under a project key (e.g. extra_paths:\n  - path1)
      if (curItem && curListKey && indent >= curListIndent && content.startsWith('- ')) {
        const arr = curItem[curListKey];
        if (Array.isArray(arr)) arr.push(parseYamlValue(content.slice(2)));
        continue;
      }
      if (curListKey && indent < curListIndent) {
        curListKey = null;
      }

      // New project list item: `- id: foo` or `-`
      if (content.startsWith('- ') || content === '-') {
        const isTopItem = itemBaseIndent === -1 || indent <= itemBaseIndent;
        if (isTopItem) {
          itemBaseIndent = indent;
          curItem = {};
          curListKey = null;
          projects.push(curItem);
          const rest = content.slice(1).trim();
          if (rest) {
            const kv = splitKeyValue(rest);
            if (kv) {
              if (kv.value === '') {
                curItem[kv.key] = [];
                curListKey = kv.key;
                curListIndent = indent + 1;
              } else {
                curItem[kv.key] = parseYamlValue(kv.value);
              }
            }
          }
          continue;
        }
      }

      if (curItem && indent > itemBaseIndent) {
        const kv = splitKeyValue(content);
        if (kv) {
          curListKey = null;
          if (kv.value === '') {
            curItem[kv.key] = [];
            curListKey = kv.key;
            curListIndent = indent + 1;
          } else {
            curItem[kv.key] = parseYamlValue(kv.value);
          }
        }
      }
    }
    rawProjects = projects;
  }

  const entries: RegistryProjectEntry[] = [];
  for (const item of rawProjects) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === 'string' ? obj.id.trim() : '';
    const rawPath = typeof obj.path === 'string' ? obj.path.trim() : '';
    if (!id || !rawPath) continue;
    const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : id;
    const extraPaths = Array.isArray(obj.extra_paths)
      ? obj.extra_paths.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map(x => x.trim())
      : Array.isArray(obj.extraPaths)
        ? obj.extraPaths.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map(x => x.trim())
        : [];
    const group =
      typeof obj.group === 'string' && obj.group.trim()
        ? obj.group.trim()
        : typeof obj.track === 'string' && obj.track.trim()
          ? obj.track.trim()
          : undefined;
    const types = Array.isArray(obj.types)
      ? obj.types.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map(x => x.trim())
      : [];
    const stage = typeof obj.stage === 'string' && obj.stage.trim() ? obj.stage.trim() : undefined;
    const domain = typeof obj.domain === 'string' && obj.domain.trim() ? obj.domain.trim() : undefined;
    const docs = Array.isArray(obj.docs)
      ? obj.docs.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map(x => x.trim())
      : [];
    entries.push({ id, name, path: rawPath, extraPaths, group, types, stage, domain, docs });
  }
  return entries;
}

// ---- Playbook parameter validation ----

export class CockpitConfigError extends Error {
  status: number;
  code: string;
  constructor(status: number, message: string, code: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function parseParamSchemaList(
  rawList: unknown,
  kind: 'script' | 'cli_session',
  playbookId: string,
): { ok: true; schema: CockpitPlaybookParamSchema[] } | { ok: false; reason: string } {
  if (rawList === undefined) return { ok: true, schema: [] };
  if (!Array.isArray(rawList)) return { ok: false, reason: `剧本 ${playbookId} 的 paramsSchema 必须是数组` };
  const out: CockpitPlaybookParamSchema[] = [];
  const seen = new Set<string>();
  for (const item of rawList) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, reason: `剧本 ${playbookId} 存在无效参数定义` };
    }
    const p = item as Record<string, unknown>;
    const name = typeof p.name === 'string' ? p.name.trim() : '';
    const label = typeof p.label === 'string' && p.label.trim() ? p.label.trim() : name;
    const type = p.type;
    if (!name || !/^[A-Za-z_][A-Za-z0-9_]{0,47}$/.test(name) || seen.has(name)) {
      return { ok: false, reason: `剧本 ${playbookId} 参数名无效或重复：${name || '(empty)'}` };
    }
    seen.add(name);
    if (type !== 'string' && type !== 'number' && type !== 'boolean' && type !== 'projectId') {
      return { ok: false, reason: `剧本 ${playbookId} 参数 ${name} 类型无效` };
    }
    let enumVals: string[] | undefined;
    if (p.enum !== undefined) {
      if (!Array.isArray(p.enum) || p.enum.length === 0 || !p.enum.every(v => typeof v === 'string' && v.length > 0)) {
        return { ok: false, reason: `剧本 ${playbookId} 参数 ${name} 的 enum 必须为非空字符串数组` };
      }
      enumVals = [...new Set(p.enum as string[])];
    }
    // Hard guard: cli_session MUST NOT accept free-text string parameters (prevents mobile prompt injection).
    if (kind === 'cli_session' && type === 'string' && !enumVals) {
      return { ok: false, reason: `cli_session 剧本 ${playbookId} 参数 ${name} 严禁自由文本 string，必须声明 enum` };
    }
    let pattern: string | undefined;
    if (p.pattern !== undefined) {
      if (typeof p.pattern !== 'string' || !p.pattern) {
        return { ok: false, reason: `剧本 ${playbookId} 参数 ${name} 的 pattern 无效` };
      }
      try {
        new RegExp(p.pattern);
      } catch {
        return { ok: false, reason: `剧本 ${playbookId} 参数 ${name} 的正则无效` };
      }
      pattern = p.pattern;
    }
    const maxLength = typeof p.maxLength === 'number' && Number.isInteger(p.maxLength) && p.maxLength > 0 ? Math.min(p.maxLength, 1024) : undefined;
    const min = typeof p.min === 'number' && Number.isFinite(p.min) ? p.min : undefined;
    const max = typeof p.max === 'number' && Number.isFinite(p.max) ? p.max : undefined;
    const required = Boolean(p.required);
    const defaultValue =
      typeof p.defaultValue === 'string' || typeof p.defaultValue === 'number' || typeof p.defaultValue === 'boolean'
        ? p.defaultValue
        : undefined;
    out.push({
      name,
      label,
      type,
      required,
      ...(enumVals ? { enum: enumVals } : {}),
      ...(pattern ? { pattern } : {}),
      ...(maxLength !== undefined ? { maxLength } : {}),
      ...(min !== undefined ? { min } : {}),
      ...(max !== undefined ? { max } : {}),
      ...(defaultValue !== undefined ? { defaultValue } : {}),
    });
  }
  return { ok: true, schema: out };
}

export function validatePlaybookParams(
  playbook: Pick<CockpitPlaybookConfig, 'id' | 'paramsSchema'>,
  rawParams: unknown,
  validProjectIds?: ReadonlySet<string>,
): Record<string, unknown> {
  if (rawParams !== undefined && (!rawParams || typeof rawParams !== 'object' || Array.isArray(rawParams))) {
    throw new CockpitConfigError(400, '参数必须是 JSON 对象', 'invalid-params');
  }
  const input = (rawParams ?? {}) as Record<string, unknown>;
  const allowedKeys = new Set(playbook.paramsSchema.map(p => p.name));
  for (const key of Object.keys(input)) {
    if (!allowedKeys.has(key)) {
      throw new CockpitConfigError(400, `剧本 ${playbook.id} 不接受未知参数：${key}`, 'unknown-param');
    }
  }
  const out: Record<string, unknown> = {};
  for (const spec of playbook.paramsSchema) {
    const val = input[spec.name] !== undefined ? input[spec.name] : spec.defaultValue;
    if (val === undefined || val === null || val === '') {
      if (spec.required) {
        throw new CockpitConfigError(400, `缺少必填参数：${spec.label}`, 'missing-param');
      }
      continue;
    }
    if (spec.type === 'string') {
      if (typeof val !== 'string') throw new CockpitConfigError(400, `参数 ${spec.label} 必须为字符串`, 'invalid-param');
      const maxLen = spec.maxLength ?? 256;
      if (val.length > maxLen) throw new CockpitConfigError(400, `参数 ${spec.label} 超过长度上限 ${maxLen}`, 'invalid-param');
      if (spec.enum && !spec.enum.includes(val)) {
        throw new CockpitConfigError(400, `参数 ${spec.label} 不在允许的枚举值中`, 'invalid-param');
      }
      if (spec.pattern && !new RegExp(spec.pattern).test(val)) {
        throw new CockpitConfigError(400, `参数 ${spec.label} 格式不符合要求`, 'invalid-param');
      }
      out[spec.name] = val;
    } else if (spec.type === 'number') {
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        throw new CockpitConfigError(400, `参数 ${spec.label} 必须为有效数字`, 'invalid-param');
      }
      if (spec.min !== undefined && val < spec.min) {
        throw new CockpitConfigError(400, `参数 ${spec.label} 不能小于 ${spec.min}`, 'invalid-param');
      }
      if (spec.max !== undefined && val > spec.max) {
        throw new CockpitConfigError(400, `参数 ${spec.label} 不能大于 ${spec.max}`, 'invalid-param');
      }
      out[spec.name] = val;
    } else if (spec.type === 'boolean') {
      if (typeof val !== 'boolean') {
        throw new CockpitConfigError(400, `参数 ${spec.label} 必须为布尔值`, 'invalid-param');
      }
      out[spec.name] = val;
    } else if (spec.type === 'projectId') {
      if (typeof val !== 'string' || !val.trim()) {
        throw new CockpitConfigError(400, `参数 ${spec.label} 必须为项目 ID`, 'invalid-param');
      }
      if (validProjectIds && !validProjectIds.has(val)) {
        throw new CockpitConfigError(400, `项目不存在：${val}`, 'invalid-project');
      }
      out[spec.name] = val;
    }
  }
  return out;
}

// ---- Main cockpit.json loader ----

function clampInt(v: unknown, def: number, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return def;
  return Math.max(min, Math.min(max, Math.round(v)));
}

function isNonEmptyStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.length > 0 && v.every(x => typeof x === 'string' && x.length > 0);
}

function parseLockTarget(raw: unknown): CockpitLockTarget | null {
  if (raw === 'cwd' || raw === 'param:projectId') return raw;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const p = (raw as Record<string, unknown>).path;
    if (typeof p === 'string' && p.trim()) return { path: p.trim() };
  }
  return null;
}

function isValidTimeZone(tz: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const VALID_PLUGIN_ICONS = new Set<CockpitPluginIcon>(['chart', 'link', 'video', 'book', 'grid']);

function parseLoopbackHttpUrl(raw: unknown): { url: string; origin: string } | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    const host = parsed.hostname.toLowerCase();
    if (parsed.protocol !== 'http:' || (host !== '127.0.0.1' && host !== 'localhost')) return null;
    return { url: parsed.toString(), origin: parsed.origin };
  } catch {
    return null;
  }
}

function parseServiceObject(
  so: Record<string, unknown>,
  fallbackId: string,
  fallbackName: string,
  defaultStartMode: 'eager' | 'on-demand',
  warnings: string[],
): CockpitServiceConfig | null {
  const id = typeof so.id === 'string' && so.id.trim() ? so.id.trim() : fallbackId;
  const name = typeof so.name === 'string' && so.name.trim() ? so.name.trim() : fallbackName || id;
  if (!id || !ID_RE.test(id)) {
    warnings.push(`跳过无效伴随服务 ID：${id || '(empty)'}`);
    return null;
  }
  if (
    !Array.isArray(so.command) ||
    so.command.length === 0 ||
    !so.command.every(x => typeof x === 'string' && x.length > 0 && !x.includes('\0'))
  ) {
    warnings.push(`跳过命令格式非法的伴随服务：${id}`);
    return null;
  }
  const command = (so.command as string[]).slice();
  const cwd =
    typeof so.cwd === 'string' && so.cwd.trim() && !so.cwd.includes('\0') ? so.cwd.trim() : undefined;
  let env: Record<string, string> | undefined;
  if (so.env && typeof so.env === 'object' && !Array.isArray(so.env)) {
    const cleanEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(so.env as Record<string, unknown>)) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && typeof v === 'string' && !v.includes('\0')) {
        cleanEnv[k] = v;
      }
    }
    if (Object.keys(cleanEnv).length > 0) env = cleanEnv;
  }
  let healthUrl: string | undefined;
  if (typeof so.healthUrl === 'string' && so.healthUrl.trim()) {
    const parsedHealth = parseLoopbackHttpUrl(so.healthUrl);
    if (!parsedHealth) {
      warnings.push(`伴随服务 ${id} 的 healthUrl 仅允许 http://127.0.0.1 或 http://localhost，已跳过`);
      return null;
    }
    healthUrl = parsedHealth.url;
  }
  const startupTimeoutMs = clampInt(so.startupTimeoutMs, 15_000, 1000, 60_000);
  const restartOnExit = so.restartOnExit !== false;
  const startMode: 'eager' | 'on-demand' =
    so.startMode === 'on-demand' ? 'on-demand' : so.startMode === 'eager' ? 'eager' : defaultStartMode;
  const enabled = so.enabled !== false;
  const configHash = crypto
    .createHash('sha256')
    .update(JSON.stringify({ command, cwd: cwd ?? null, env: env ?? null, healthUrl: healthUrl ?? null, restartOnExit, startMode }))
    .digest('hex')
    .slice(0, 16);
  return {
    id,
    name: name || id,
    command,
    ...(cwd ? { cwd } : {}),
    ...(env ? { env } : {}),
    ...(healthUrl ? { healthUrl } : {}),
    startupTimeoutMs,
    restartOnExit,
    startMode,
    enabled,
    configHash,
  };
}

function parsePluginObject(
  po: Record<string, unknown>,
  fallbackId: string,
  pluginDir: string | null,
  warnings: string[],
): { plugin: CockpitPluginConfig; embeddedService?: CockpitServiceConfig } | null {
  const id = typeof po.id === 'string' && po.id.trim() ? po.id.trim() : fallbackId;
  if (!id || !ID_RE.test(id)) {
    warnings.push(`跳过无效插件 ID：${id || '(empty)'}`);
    return null;
  }
  const name = typeof po.name === 'string' && po.name.trim() ? po.name.trim().slice(0, 40) : id;
  const parsedUrl = parseLoopbackHttpUrl(po.url);
  if (!parsedUrl) {
    warnings.push(`插件 ${id} 的 url 仅允许 http://127.0.0.1 或 http://localhost，已拒载`);
    return null;
  }
  const description = typeof po.description === 'string' && po.description.trim() ? po.description.trim().slice(0, 140) : undefined;
  const shortName = typeof po.shortName === 'string' && po.shortName.trim() ? po.shortName.trim().slice(0, 12) : undefined;
  const rawIcon = typeof po.icon === 'string' ? po.icon.trim() : '';
  const icon: CockpitPluginIcon = VALID_PLUGIN_ICONS.has(rawIcon as CockpitPluginIcon) ? (rawIcon as CockpitPluginIcon) : 'grid';
  const order = clampInt(po.order, 50, 0, 999);
  const startMode: 'eager' | 'on-demand' = po.startMode === 'on-demand' ? 'on-demand' : 'eager';
  const enabled = po.enabled !== false;

  let embeddedService: CockpitServiceConfig | undefined;
  let serviceId = typeof po.serviceId === 'string' && ID_RE.test(po.serviceId.trim()) ? po.serviceId.trim() : undefined;
  if (po.service && typeof po.service === 'object' && !Array.isArray(po.service)) {
    const svcRaw = { ...(po.service as Record<string, unknown>) };
    if (!svcRaw.cwd && pluginDir) svcRaw.cwd = pluginDir;
    if (svcRaw.enabled === undefined) svcRaw.enabled = enabled;
    const parsedSvc = parseServiceObject(svcRaw, id, name, startMode, warnings);
    if (parsedSvc) {
      embeddedService = parsedSvc;
      serviceId = parsedSvc.id;
    }
  }
  return {
    plugin: {
      id,
      name,
      ...(shortName ? { shortName } : {}),
      ...(po.quiet === true ? { quiet: true } : {}),
      ...(description ? { description } : {}),
      icon,
      order,
      url: parsedUrl.url,
      origin: parsedUrl.origin,
      ...(serviceId ? { serviceId } : {}),
      startMode,
      enabled,
    },
    ...(embeddedService ? { embeddedService } : {}),
  };
}

function loadLocalPluginManifests(
  stateDir: string,
  warnings: string[],
): { plugins: CockpitPluginConfig[]; services: CockpitServiceConfig[] } {
  const pluginsDir = path.join(stateDir, 'plugins');
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(pluginsDir, { withFileTypes: true });
  } catch {
    return { plugins: [], services: [] };
  }
  const plugins: CockpitPluginConfig[] = [];
  const services: CockpitServiceConfig[] = [];
  const seenPlugin = new Set<string>();
  const dirs = entries.filter(e => e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name));
  for (const dirEnt of dirs) {
    const pluginDir = path.join(pluginsDir, dirEnt.name);
    const manifestPath = path.join(pluginDir, 'manifest.json');
    let text: string;
    try {
      text = fs.readFileSync(manifestPath, 'utf8');
    } catch {
      continue;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (e) {
      warnings.push(`插件清单 ${dirEnt.name}/manifest.json 解析失败：${(e as Error).message}`);
      continue;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      warnings.push(`插件清单 ${dirEnt.name}/manifest.json 必须为 JSON 对象`);
      continue;
    }
    const obj = raw as Record<string, unknown>;
    if (obj.version !== undefined && obj.version !== 1) {
      warnings.push(`插件清单 ${dirEnt.name}/manifest.json 版本不支持：${String(obj.version)}`);
      continue;
    }
    const res = parsePluginObject(obj, dirEnt.name, pluginDir, warnings);
    if (!res) continue;
    if (seenPlugin.has(res.plugin.id)) {
      warnings.push(`跳过重复本地插件 ID：${res.plugin.id}`);
      continue;
    }
    seenPlugin.add(res.plugin.id);
    plugins.push(res.plugin);
    if (res.embeddedService) services.push(res.embeddedService);
  }
  return { plugins, services };
}

export function loadCockpitConfig(stateDir: string): LoadedCockpitConfig {
  const configPath = path.join(stateDir, 'cockpit.json');
  const defaultTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const manifestWarnings: string[] = [];
  const discovered = loadLocalPluginManifests(stateDir, manifestWarnings);
  const empty = (hasCockpitConfig: boolean, configError?: string, warnings: string[] = []): LoadedCockpitConfig => ({
    configPath,
    hasCockpitConfig,
    ...(configError ? { configError } : {}),
    warnings: [...warnings, ...manifestWarnings],
    timezone: defaultTz,
    assistant: { ...DEFAULT_ASSISTANT_CONFIG, briefingAiEnabled: false },
    jarvis: DEFAULT_JARVIS_CONFIG,
    registryProjects: [],
    aliasToPrimaryPath: new Map(),
    pathToRegistryId: new Map(),
    connectors: [],
    playbooks: [],
    playbooksById: new Map(),
    schedules: [],
    schedulesById: new Map(),
    services: discovered.services,
    plugins: [...discovered.plugins].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id)),
  });

  // Fail-closed: check file existence independent of whether it parses cleanly.
  let exists = false;
  try {
    fs.statSync(configPath);
    exists = true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return empty(false);
    return empty(true, `无法访问 cockpit.json：${(e as Error).message}`);
  }
  if (!exists) return empty(false);

  let rawObj: Record<string, unknown>;
  try {
    const text = fs.readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return empty(true, 'cockpit.json 根节点必须为 JSON 对象');
    }
    rawObj = parsed as Record<string, unknown>;
    if (rawObj.version !== 1) {
      return empty(true, `cockpit.json 版本不支持：${String(rawObj.version)}（仅支持 version: 1）`);
    }
  } catch (e) {
    return empty(true, `cockpit.json 解析失败：${(e as Error).message}`);
  }

  const warnings: string[] = [];
  let timezone = defaultTz;
  if (typeof rawObj.timezone === 'string' && rawObj.timezone.trim()) {
    if (isValidTimeZone(rawObj.timezone.trim())) timezone = rawObj.timezone.trim();
    else warnings.push(`无效时区 ${rawObj.timezone}，已回退到本机时区 ${defaultTz}`);
  }

  // 1) External projectsRegistry (read-only)
  let projectsRegistry: CockpitProjectsRegistryConfig | undefined;
  let registryProjects: RegistryProjectEntry[] = [];
  const aliasToPrimaryPath = new Map<string, string>();
  const pathToRegistryId = new Map<string, string>();
  if (rawObj.projectsRegistry && typeof rawObj.projectsRegistry === 'object' && !Array.isArray(rawObj.projectsRegistry)) {
    const pr = rawObj.projectsRegistry as Record<string, unknown>;
    const regPath = typeof pr.path === 'string' ? pr.path.trim() : '';
    if (regPath) {
      const defRaw = pr.defaultGroup && typeof pr.defaultGroup === 'object' ? (pr.defaultGroup as Record<string, unknown>) : {};
      const defaultGroup = {
        id: typeof defRaw.id === 'string' && ID_RE.test(defRaw.id) ? defRaw.id : DEFAULT_GROUP.id,
        name: typeof defRaw.name === 'string' && defRaw.name.trim() ? defRaw.name.trim() : DEFAULT_GROUP.name,
        order: clampInt(defRaw.order, DEFAULT_GROUP.order, -999, 9999),
      };
      const groups: CockpitGroupRule[] = [];
      const seenGroups = new Set<string>();
      if (Array.isArray(pr.groups)) {
        for (const g of pr.groups) {
          if (!g || typeof g !== 'object' || Array.isArray(g)) continue;
          const go = g as Record<string, unknown>;
          const id = typeof go.id === 'string' ? go.id.trim() : '';
          const name = typeof go.name === 'string' ? go.name.trim() : '';
          if (!id || !ID_RE.test(id) || !name || seenGroups.has(id)) {
            warnings.push(`跳过无效或重复赛道分组定义：${id || '(empty)'}`);
            continue;
          }
          seenGroups.add(id);
          groups.push({
            id,
            name,
            order: clampInt(go.order, groups.length + 1, -999, 9999),
            ...(Array.isArray(go.matchTypes)
              ? { matchTypes: go.matchTypes.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())) }
              : {}),
            ...(Array.isArray(go.matchIds)
              ? { matchIds: go.matchIds.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())) }
              : {}),
            ...(Array.isArray(go.matchPathPrefix)
              ? { matchPathPrefix: go.matchPathPrefix.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())) }
              : {}),
          });
        }
      }
      projectsRegistry = { path: regPath, defaultGroup, groups };
      try {
        const regText = fs.readFileSync(regPath, 'utf8');
        registryProjects = parseProjectsRegistryContent(regText, regPath);
        for (const entry of registryProjects) {
          const primaryCanon = canonicalPath(entry.path);
          pathToRegistryId.set(primaryCanon, entry.id);
          for (const extra of entry.extraPaths) {
            const extraCanon = canonicalPath(extra);
            aliasToPrimaryPath.set(extraCanon, primaryCanon);
            pathToRegistryId.set(extraCanon, entry.id);
          }
        }
      } catch (e) {
        warnings.push(`外部项目注册表读取失败（已降级为空映射）：${(e as Error).message}`);
      }
    }
  }

  // 1b) Optional read-only compiledMemory (never hardcodes personal paths; silent no-op when unconfigured/missing)
  let compiledMemory: CockpitCompiledMemoryConfig | undefined;
  if (rawObj.compiledMemory !== undefined) {
    if (rawObj.compiledMemory && typeof rawObj.compiledMemory === 'object' && !Array.isArray(rawObj.compiledMemory)) {
      const cm = rawObj.compiledMemory as Record<string, unknown>;
      const dir = typeof cm.dir === 'string' ? cm.dir.trim() : '';
      if (!dir) {
        warnings.push('compiledMemory 缺少合法 dir 路径，已跳过编译记忆注入');
      } else {
        compiledMemory = {
          dir: path.isAbsolute(dir) ? dir : path.resolve(stateDir, dir),
          maxTotalBytes: clampInt(
            cm.maxTotalBytes,
            DEFAULT_COMPILED_MEMORY_MAX_BYTES,
            MIN_COMPILED_MEMORY_MAX_BYTES,
            MAX_COMPILED_MEMORY_MAX_BYTES,
          ),
          enabled: cm.enabled !== false,
        };
      }
    } else if (rawObj.compiledMemory !== null) {
      warnings.push('compiledMemory 必须为 JSON 对象，已忽略');
    }
  }

  // 1c) Optional assistant (personal butler display name, on-demand AI briefing engine & idea capture bridge)
  const assistant: CockpitAssistantConfig = { ...DEFAULT_ASSISTANT_CONFIG };
  if (rawObj.assistant !== undefined) {
    if (rawObj.assistant && typeof rawObj.assistant === 'object' && !Array.isArray(rawObj.assistant)) {
      const ao = rawObj.assistant as Record<string, unknown>;
      if (typeof ao.name === 'string' && ao.name.trim()) {
        assistant.name = [...ao.name.trim()].slice(0, 24).join('');
      }
      if (ao.briefingAgent !== undefined) {
        if (ao.briefingAgent === 'claude' || ao.briefingAgent === 'codex') {
          assistant.briefingAgent = ao.briefingAgent;
        } else {
          warnings.push(`assistant.briefingAgent 仅支持 'claude' 或 'codex'（严禁无头 agy），已回退为 'claude'`);
        }
      }
      if (ao.briefingAiEnabled === false) {
        assistant.briefingAiEnabled = false;
      }
      if (ao.ideaCaptureCommand !== undefined) {
        if (isNonEmptyStringArray(ao.ideaCaptureCommand)) {
          assistant.ideaCaptureCommand = [...ao.ideaCaptureCommand];
        } else {
          warnings.push('assistant.ideaCaptureCommand 必须为非空字符串数组，已忽略');
        }
      }
      if (typeof ao.ideaCaptureCwd === 'string' && ao.ideaCaptureCwd.trim()) {
        assistant.ideaCaptureCwd = ao.ideaCaptureCwd.trim();
      }
    } else if (rawObj.assistant !== null) {
      warnings.push('assistant 必须为 JSON 对象，已忽略');
    }
  }

  // 1d) Optional jarvis (decision sources, daily launch, review strip, study slot)
  const jarvis = parseJarvisConfig(rawObj.jarvis, warnings);

  const defaultGroupId = projectsRegistry?.defaultGroup.id ?? DEFAULT_GROUP.id;

  // 2) Connectors v0
  const connectors: CockpitConnectorConfig[] = [];
  const seenConn = new Set<string>();
  if (Array.isArray(rawObj.connectors)) {
    for (const c of rawObj.connectors) {
      if (!c || typeof c !== 'object' || Array.isArray(c)) continue;
      const co = c as Record<string, unknown>;
      const id = typeof co.id === 'string' ? co.id.trim() : '';
      const name = typeof co.name === 'string' ? co.name.trim() : id;
      if (!id || !ID_RE.test(id) || seenConn.has(id)) {
        warnings.push(`跳过无效或重复连接器 ID：${id || '(empty)'}`);
        continue;
      }
      if (!isNonEmptyStringArray(co.command)) {
        warnings.push(`连接器 ${id} 缺少合法 command 字符串数组，已拒载`);
        continue;
      }
      seenConn.add(id);
      connectors.push({
        id,
        name: name || id,
        groupId: typeof co.groupId === 'string' && ID_RE.test(co.groupId.trim()) ? co.groupId.trim() : defaultGroupId,
        command: [...co.command],
        ...(typeof co.cwd === 'string' && co.cwd.trim() ? { cwd: co.cwd.trim() } : {}),
        timeoutMs: clampInt(co.timeoutMs, DEFAULT_CONNECTOR_TIMEOUT_MS, 1000, MAX_CONNECTOR_TIMEOUT_MS),
        maxOutputBytes: clampInt(co.maxOutputBytes, DEFAULT_CONNECTOR_MAX_BYTES, 4096, MAX_CONNECTOR_MAX_BYTES),
        cacheTtlSec: clampInt(co.cacheTtlSec, DEFAULT_CONNECTOR_CACHE_TTL_SEC, 30, 3600),
        enabled: co.enabled !== false,
      });
    }
  }

  // 3) Playbooks
  const playbooks: CockpitPlaybookConfig[] = [];
  const playbooksById = new Map<string, CockpitPlaybookConfig>();
  if (Array.isArray(rawObj.playbooks)) {
    for (const p of rawObj.playbooks) {
      if (!p || typeof p !== 'object' || Array.isArray(p)) continue;
      const po = p as Record<string, unknown>;
      const id = typeof po.id === 'string' ? po.id.trim() : '';
      const name = typeof po.name === 'string' ? po.name.trim() : id;
      if (!id || !ID_RE.test(id) || playbooksById.has(id)) {
        warnings.push(`跳过无效或重复剧本 ID：${id || '(empty)'}`);
        continue;
      }
      const kind = po.kind;
      if (kind !== 'script' && kind !== 'cli_session') {
        warnings.push(`剧本 ${id} kind 无效，已拒载`);
        continue;
      }
      const riskLevel = po.riskLevel;
      if (riskLevel !== 'read' && riskLevel !== 'write-local' && riskLevel !== 'external') {
        warnings.push(`剧本 ${id} riskLevel 无效，已拒载`);
        continue;
      }
      const schemaRes = parseParamSchemaList(po.paramsSchema, kind, id);
      if (!schemaRes.ok) {
        warnings.push(schemaRes.reason);
        continue;
      }
      const approvalOnly = Boolean(po.approvalOnly) || riskLevel === 'external';
      const allowMobile = !approvalOnly && Boolean(po.allowMobile);
      const allowMobileApprove = po.allowMobileApprove !== false;
      const groupId = typeof po.groupId === 'string' && ID_RE.test(po.groupId.trim()) ? po.groupId.trim() : defaultGroupId;
      const description = typeof po.description === 'string' ? po.description.trim().slice(0, 300) : '';

      if (kind === 'script') {
        if (!isNonEmptyStringArray(po.command)) {
          warnings.push(`脚本剧本 ${id} 缺少合法 command 字符串数组，已拒载`);
          continue;
        }
        const lockMode: CockpitLockMode =
          riskLevel === 'write-local' || riskLevel === 'external'
            ? 'exclusive'
            : po.lockMode === 'exclusive'
              ? 'exclusive'
              : 'none';
        let lockTarget: CockpitLockTarget | undefined;
        if (lockMode === 'exclusive') {
          const parsedTarget = parseLockTarget(po.lockTarget);
          if (!parsedTarget) {
            warnings.push(`独占脚本剧本 ${id} 必须显式声明合法 lockTarget（'cwd' | 'param:projectId' | { path }），已拒载`);
            continue;
          }
          if (parsedTarget === 'param:projectId' && !schemaRes.schema.some(s => s.name === 'projectId' && s.type === 'projectId')) {
            warnings.push(`独占脚本剧本 ${id} 的 lockTarget 为 param:projectId，但 paramsSchema 缺少 projectId 参数，已拒载`);
            continue;
          }
          lockTarget = parsedTarget;
        }
        const timeoutMs = clampInt(po.timeoutMs, DEFAULT_SCRIPT_TIMEOUT_MS, 1000, MAX_SCRIPT_TIMEOUT_MS);
        const cwd = typeof po.cwd === 'string' && po.cwd.trim() ? po.cwd.trim() : undefined;
        const pb: CockpitPlaybookConfig = {
          id,
          name: name || id,
          description,
          groupId,
          kind: 'script',
          riskLevel,
          lockMode,
          ...(lockTarget ? { lockTarget } : {}),
          approvalOnly,
          allowMobile,
          allowMobileApprove,
          command: [...po.command],
          ...(cwd ? { cwd } : {}),
          timeoutMs,
          paramsSchema: schemaRes.schema,
          actionSpecSha256: computeActionSpecSha256({
            id,
            command: [...po.command],
            cwd,
            riskLevel,
            allowMobileApprove,
            lockMode,
            lockTarget,
            timeoutMs,
          }),
        };
        playbooks.push(pb);
        playbooksById.set(id, pb);
      } else {
        // cli_session
        const agent = typeof po.agent === 'string' && po.agent.trim() ? po.agent.trim() : '';
        const promptTemplate = typeof po.promptTemplate === 'string' ? po.promptTemplate.trim() : '';
        if (!agent || !promptTemplate) {
          warnings.push(`cli_session 剧本 ${id} 必须提供 agent 与 promptTemplate，已拒载`);
          continue;
        }
        if (riskLevel === 'external') {
          warnings.push(`cli_session 剧本 ${id} 不允许设为 external 风险级别，已拒载`);
          continue;
        }
        let quotaGuard: CockpitPlaybookQuotaGuard | undefined;
        if (po.quotaGuard && typeof po.quotaGuard === 'object' && !Array.isArray(po.quotaGuard)) {
          const qg = po.quotaGuard as Record<string, unknown>;
          const qAgent = typeof qg.agent === 'string' && qg.agent.trim() ? qg.agent.trim() : agent;
          const maxUsedPercent = clampInt(qg.maxUsedPercent, 90, 1, 100);
          quotaGuard = {
            agent: qAgent,
            ...(typeof qg.pool === 'string' && qg.pool.trim() ? { pool: qg.pool.trim() } : {}),
            maxUsedPercent,
          };
        }
        const pb: CockpitPlaybookConfig = {
          id,
          name: name || id,
          description,
          groupId,
          kind: 'cli_session',
          riskLevel,
          lockMode: 'none',
          approvalOnly: false,
          allowMobile: Boolean(po.allowMobile),
          allowMobileApprove: false,
          agent,
          ...(typeof po.model === 'string' && po.model.trim() ? { model: po.model.trim() } : {}),
          promptTemplate,
          timeoutMs: DEFAULT_SCRIPT_TIMEOUT_MS,
          ...(quotaGuard ? { quotaGuard } : {}),
          paramsSchema: schemaRes.schema,
          actionSpecSha256: '',
        };
        playbooks.push(pb);
        playbooksById.set(id, pb);
      }
    }
  }

  // 4) Schedules (Phase 1 hard guard: deterministic read-only scripts ONLY)
  const schedules: CockpitScheduleConfig[] = [];
  const schedulesById = new Map<string, CockpitScheduleConfig>();
  if (Array.isArray(rawObj.schedules)) {
    for (const s of rawObj.schedules) {
      if (!s || typeof s !== 'object' || Array.isArray(s)) continue;
      const so = s as Record<string, unknown>;
      const id = typeof so.id === 'string' ? so.id.trim() : '';
      const name = typeof so.name === 'string' ? so.name.trim() : id;
      const cron = typeof so.cron === 'string' ? so.cron.trim() : '';
      const playbookId = typeof so.playbookId === 'string' ? so.playbookId.trim() : '';
      if (!id || !ID_RE.test(id) || schedulesById.has(id)) {
        warnings.push(`跳过无效或重复定时任务 ID：${id || '(empty)'}`);
        continue;
      }
      const pb = playbooksById.get(playbookId);
      if (!pb) {
        warnings.push(`定时任务 ${id} 引用了不存在的剧本 ${playbookId}，已拒载`);
        continue;
      }
      if (pb.kind !== 'script' || pb.riskLevel !== 'read' || pb.approvalOnly) {
        warnings.push(`定时任务 ${id} 违反 Phase 1 护栏：仅允许绑定确定性只读脚本（script + read），已拒载`);
        continue;
      }
      if (!cron || cron.split(/\s+/).length !== 5) {
        warnings.push(`定时任务 ${id} 的 cron 表达式必须是 5 段格式，已拒载`);
        continue;
      }
      let validatedParams: Record<string, unknown>;
      try {
        validatedParams = validatePlaybookParams(pb, so.params ?? {});
      } catch (e) {
        warnings.push(`定时任务 ${id} 参数校验失败（${(e as Error).message}），已拒载`);
        continue;
      }
      const sched: CockpitScheduleConfig = {
        id,
        name: name || id,
        cron,
        playbookId,
        params: validatedParams,
        misfirePolicy: 'skip',
        graceWindowSec: clampInt(so.graceWindowSec, 60, 10, 3600),
        notifyOnSuccess: Boolean(so.notifyOnSuccess),
        enabled: so.enabled !== false,
      };
      schedules.push(sched);
      schedulesById.set(id, sched);
    }
  }

  // 5) Companion services & local web plugins (cockpit.json + <stateDir>/plugins/*/manifest.json)
  warnings.push(...manifestWarnings);
  const services: CockpitServiceConfig[] = [];
  const seenSvc = new Set<string>();
  if (Array.isArray(rawObj.services)) {
    for (const s of rawObj.services) {
      if (!s || typeof s !== 'object' || Array.isArray(s)) continue;
      const parsedSvc = parseServiceObject(s as Record<string, unknown>, '', '', 'eager', warnings);
      if (!parsedSvc) continue;
      if (seenSvc.has(parsedSvc.id)) {
        warnings.push(`跳过重复伴随服务 ID：${parsedSvc.id}`);
        continue;
      }
      seenSvc.add(parsedSvc.id);
      services.push(parsedSvc);
    }
  }

  const plugins: CockpitPluginConfig[] = [];
  const seenPlugin = new Set<string>();
  if (Array.isArray(rawObj.plugins)) {
    for (const p of rawObj.plugins) {
      if (!p || typeof p !== 'object' || Array.isArray(p)) continue;
      const res = parsePluginObject(p as Record<string, unknown>, '', null, warnings);
      if (!res) continue;
      if (seenPlugin.has(res.plugin.id)) {
        warnings.push(`跳过重复插件 ID：${res.plugin.id}`);
        continue;
      }
      seenPlugin.add(res.plugin.id);
      plugins.push(res.plugin);
      if (res.embeddedService && !seenSvc.has(res.embeddedService.id)) {
        seenSvc.add(res.embeddedService.id);
        services.push(res.embeddedService);
      }
    }
  }

  for (const p of discovered.plugins) {
    if (seenPlugin.has(p.id)) {
      warnings.push(`本地插件 ${p.id} 与 cockpit.json 中定义重名，优先保留 cockpit.json 配置`);
      continue;
    }
    seenPlugin.add(p.id);
    plugins.push(p);
  }
  for (const svc of discovered.services) {
    if (!seenSvc.has(svc.id)) {
      seenSvc.add(svc.id);
      services.push(svc);
    }
  }
  plugins.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));

  return {
    configPath,
    hasCockpitConfig: true,
    warnings,
    timezone,
    ...(projectsRegistry ? { projectsRegistry } : {}),
    ...(compiledMemory ? { compiledMemory } : {}),
    assistant,
    jarvis,
    registryProjects,
    aliasToPrimaryPath,
    pathToRegistryId,
    connectors,
    playbooks,
    playbooksById,
    schedules,
    schedulesById,
    services,
    plugins,
  };
}

// ---- Read-only project-to-track grouping (never writes back to state.json) ----

function resolveGroupForRegistryEntry(
  entry: RegistryProjectEntry,
  registryCfg: CockpitProjectsRegistryConfig,
): { id: string; name: string; order: number } {
  const byId = new Map(registryCfg.groups.map(g => [g.id, g]));
  if (entry.group) {
    const explicit = byId.get(entry.group);
    if (explicit) return { id: explicit.id, name: explicit.name, order: explicit.order };
    return { id: entry.group, name: entry.group, order: registryCfg.defaultGroup.order - 1 };
  }
  const entryCanon = canonicalPath(entry.path);
  for (const rule of registryCfg.groups) {
    if (rule.matchIds?.includes(entry.id)) return { id: rule.id, name: rule.name, order: rule.order };
    if (rule.matchTypes?.some(t => entry.types.includes(t))) return { id: rule.id, name: rule.name, order: rule.order };
    if (
      rule.matchPathPrefix?.some(prefix => {
        const cp = canonicalPath(prefix);
        return entryCanon === cp || entryCanon.startsWith(cp + path.sep);
      })
    ) {
      return { id: rule.id, name: rule.name, order: rule.order };
    }
  }
  return registryCfg.defaultGroup;
}

export interface CockpitGroupOverrideDef {
  id: string;
  name: string;
  order: number;
}

export interface CockpitGroupOverrides {
  version: 1;
  groups: CockpitGroupOverrideDef[];
  hiddenGroupIds: string[];
  /** canonicalPath(project.path) -> target groupId */
  projectGroupMap: Record<string, string>;
  /** groupId -> ordered Shoal projectIds */
  groupProjectOrder: Record<string, string[]>;
}

const EMPTY_GROUP_OVERRIDES: CockpitGroupOverrides = {
  version: 1,
  groups: [],
  hiddenGroupIds: [],
  projectGroupMap: {},
  groupProjectOrder: {},
};

export class CockpitGroupOverrideStore {
  private readonly filePath: string;
  private data: CockpitGroupOverrides = {
    version: 1,
    groups: [],
    hiddenGroupIds: [],
    projectGroupMap: {},
    groupProjectOrder: {},
  };

  constructor(stateDir: string) {
    this.filePath = path.join(stateDir, 'cockpit', 'group-overrides.json');
    this.load();
  }

  private load(): void {
    let rawText: string;
    try {
      rawText = fs.readFileSync(this.filePath, 'utf8');
    } catch {
      return;
    }
    try {
      const parsed = JSON.parse(rawText) as Partial<CockpitGroupOverrides>;
      if (!parsed || parsed.version !== 1) return;
      const groups: CockpitGroupOverrideDef[] = Array.isArray(parsed.groups)
        ? parsed.groups
            .filter(
              (g): g is CockpitGroupOverrideDef =>
                Boolean(g && typeof g === 'object' && typeof g.id === 'string' && ID_RE.test(g.id) && typeof g.name === 'string' && g.name.trim()),
            )
            .map((g, i) => ({
              id: g.id.trim(),
              name: g.name.trim().slice(0, 40),
              order: typeof g.order === 'number' && Number.isFinite(g.order) ? Math.round(g.order) : i + 1,
            }))
        : [];
      const hiddenGroupIds = Array.isArray(parsed.hiddenGroupIds)
        ? parsed.hiddenGroupIds.filter((x): x is string => typeof x === 'string' && ID_RE.test(x))
        : [];
      const projectGroupMap: Record<string, string> = {};
      if (parsed.projectGroupMap && typeof parsed.projectGroupMap === 'object' && !Array.isArray(parsed.projectGroupMap)) {
        for (const [k, v] of Object.entries(parsed.projectGroupMap)) {
          if (typeof k === 'string' && k.trim() && typeof v === 'string' && ID_RE.test(v)) {
            projectGroupMap[k] = v;
          }
        }
      }
      const groupProjectOrder: Record<string, string[]> = {};
      if (parsed.groupProjectOrder && typeof parsed.groupProjectOrder === 'object' && !Array.isArray(parsed.groupProjectOrder)) {
        for (const [k, v] of Object.entries(parsed.groupProjectOrder)) {
          if (ID_RE.test(k) && Array.isArray(v)) {
            groupProjectOrder[k] = v.filter((id): id is string => typeof id === 'string' && Boolean(id.trim()));
          }
        }
      }
      this.data = { version: 1, groups, hiddenGroupIds, projectGroupMap, groupProjectOrder };
    } catch {
      try { fs.copyFileSync(this.filePath, `${this.filePath}.corrupt-${Date.now()}`); } catch { /* ignore */ }
    }
  }

  private persistNext(next: CockpitGroupOverrides): void {
    atomicWriteJsonFile(this.filePath, next);
    this.data = next;
  }

  get(): CockpitGroupOverrides {
    return this.data;
  }

  private snapshotBaseDefs(currentGroups: readonly CockpitProjectGroup[]): CockpitGroupOverrideDef[] {
    const byId = new Map<string, CockpitGroupOverrideDef>();
    for (const g of currentGroups) {
      if (!this.data.hiddenGroupIds.includes(g.id)) {
        byId.set(g.id, { id: g.id, name: g.name, order: g.order });
      }
    }
    for (const g of this.data.groups) {
      if (!this.data.hiddenGroupIds.includes(g.id)) {
        byId.set(g.id, { ...g });
      }
    }
    return [...byId.values()].sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
  }

  createGroup(nameRaw: string, currentGroups: readonly CockpitProjectGroup[]): CockpitGroupOverrideDef {
    const name = nameRaw.trim().slice(0, 40);
    if (!name) throw new CockpitConfigError(400, '分类名称不能为空', 'invalid-group');
    const existing = this.snapshotBaseDefs(currentGroups);
    if (existing.some(g => g.name.toLowerCase() === name.toLowerCase())) {
      throw new CockpitConfigError(409, `已存在同名分类：${name}`, 'duplicate-group');
    }
    const id = `grp-${crypto.randomBytes(4).toString('hex')}`;
    const maxOrder = existing.reduce((m, g) => Math.max(m, g.order), 0);
    const created: CockpitGroupOverrideDef = { id, name, order: maxOrder + 1 };
    const next: CockpitGroupOverrides = {
      ...this.data,
      groups: [...existing, created],
      hiddenGroupIds: this.data.hiddenGroupIds.filter(x => x !== id),
    };
    this.persistNext(next);
    return created;
  }

  renameGroup(groupId: string, nameRaw: string, currentGroups: readonly CockpitProjectGroup[]): CockpitGroupOverrideDef {
    const name = nameRaw.trim().slice(0, 40);
    if (!name) throw new CockpitConfigError(400, '分类名称不能为空', 'invalid-group');
    const existing = this.snapshotBaseDefs(currentGroups);
    const target = existing.find(g => g.id === groupId);
    if (!target) throw new CockpitConfigError(404, '未找到该分类', 'group-not-found');
    if (existing.some(g => g.id !== groupId && g.name.toLowerCase() === name.toLowerCase())) {
      throw new CockpitConfigError(409, `已存在同名分类：${name}`, 'duplicate-group');
    }
    const updated = existing.map(g => (g.id === groupId ? { ...g, name } : g));
    this.persistNext({ ...this.data, groups: updated });
    return { ...target, name };
  }

  deleteGroup(groupId: string, currentGroups: readonly CockpitProjectGroup[]): void {
    const existing = this.snapshotBaseDefs(currentGroups);
    if (!existing.some(g => g.id === groupId)) {
      throw new CockpitConfigError(404, '未找到该分类', 'group-not-found');
    }
    if (existing.length <= 1) {
      throw new CockpitConfigError(409, '至少需保留 1 个分类', 'last-group');
    }
    const remaining = existing.filter(g => g.id !== groupId);
    const fallbackId = remaining[remaining.length - 1].id;
    const nextMap: Record<string, string> = {};
    for (const [k, v] of Object.entries(this.data.projectGroupMap)) {
      nextMap[k] = v === groupId ? fallbackId : v;
    }
    const nextOrder = { ...this.data.groupProjectOrder };
    delete nextOrder[groupId];
    const hidden = new Set(this.data.hiddenGroupIds);
    hidden.add(groupId);
    this.persistNext({
      version: 1,
      groups: remaining,
      hiddenGroupIds: [...hidden],
      projectGroupMap: nextMap,
      groupProjectOrder: nextOrder,
    });
  }

  reorderGroups(orderedIds: string[], currentGroups: readonly CockpitProjectGroup[]): void {
    const existing = this.snapshotBaseDefs(currentGroups);
    const byId = new Map(existing.map(g => [g.id, g]));
    const nextGroups: CockpitGroupOverrideDef[] = [];
    const seen = new Set<string>();
    let order = 1;
    for (const id of orderedIds) {
      const hit = byId.get(id);
      if (hit && !seen.has(id)) {
        seen.add(id);
        nextGroups.push({ ...hit, order: order++ });
      }
    }
    for (const g of existing) {
      if (!seen.has(g.id)) {
        nextGroups.push({ ...g, order: order++ });
      }
    }
    this.persistNext({ ...this.data, groups: nextGroups });
  }

  assignProject(input: {
    projectId: string;
    projectPath: string;
    targetGroupId: string;
    beforeProjectId?: string;
    afterProjectId?: string;
    currentGroups: readonly CockpitProjectGroup[];
  }): void {
    const existing = this.snapshotBaseDefs(input.currentGroups);
    if (!existing.some(g => g.id === input.targetGroupId)) {
      throw new CockpitConfigError(404, '目标分类不存在', 'group-not-found');
    }
    const canon = canonicalPath(input.projectPath);
    const nextMap = { ...this.data.projectGroupMap, [canon]: input.targetGroupId };
    const nextOrder: Record<string, string[]> = {};
    for (const [gid, ids] of Object.entries(this.data.groupProjectOrder)) {
      nextOrder[gid] = ids.filter(id => id !== input.projectId);
    }
    const targetGrp = input.currentGroups.find(g => g.id === input.targetGroupId);
    const baseIds = (targetGrp ? targetGrp.projectIds : nextOrder[input.targetGroupId] ?? []).filter(
      id => id !== input.projectId,
    );
    let insertAt = baseIds.length;
    if (input.beforeProjectId) {
      const idx = baseIds.indexOf(input.beforeProjectId);
      if (idx >= 0) insertAt = idx;
    } else if (input.afterProjectId) {
      const idx = baseIds.indexOf(input.afterProjectId);
      if (idx >= 0) insertAt = idx + 1;
    }
    baseIds.splice(insertAt, 0, input.projectId);
    nextOrder[input.targetGroupId] = baseIds;
    this.persistNext({
      ...this.data,
      groups: existing,
      projectGroupMap: nextMap,
      groupProjectOrder: nextOrder,
    });
  }
}

export function buildProjectGrouping(
  shoalProjects: readonly Project[],
  cfg: LoadedCockpitConfig,
  overrides: CockpitGroupOverrides = EMPTY_GROUP_OVERRIDES,
): {
  hasProjectGroups: boolean;
  groups: CockpitProjectGroup[];
  projectLinks: Record<string, CockpitProjectGroupLink>;
} {
  const hasBaseRegistry = Boolean(
    cfg.projectsRegistry && (cfg.registryProjects.length > 0 || cfg.projectsRegistry.groups.length > 0),
  );
  const hasCustomGroups = overrides.groups.length > 0 || Object.keys(overrides.projectGroupMap).length > 0;
  if (!hasBaseRegistry && !hasCustomGroups) {
    return { hasProjectGroups: false, groups: [], projectLinks: {} };
  }

  const regCfg: CockpitProjectsRegistryConfig = cfg.projectsRegistry ?? {
    path: '',
    defaultGroup: DEFAULT_GROUP,
    groups: [],
  };
  const hiddenSet = new Set(overrides.hiddenGroupIds);
  const overrideDefsById = new Map(overrides.groups.map(g => [g.id, g]));

  const byCanonPath = new Map<string, RegistryProjectEntry>();
  for (const entry of cfg.registryProjects) {
    byCanonPath.set(canonicalPath(entry.path), entry);
    for (const extra of entry.extraPaths) {
      byCanonPath.set(canonicalPath(extra), entry);
    }
  }

  const groupMap = new Map<string, CockpitProjectGroup>();
  const ensureGroup = (g: { id: string; name: string; order: number }) => {
    const ov = overrideDefsById.get(g.id);
    const name = ov ? ov.name : g.name;
    const order = ov ? ov.order : g.order;
    let cur = groupMap.get(g.id);
    if (!cur) {
      cur = { id: g.id, name, order, projectIds: [], unregisteredProjects: [] };
      groupMap.set(g.id, cur);
    }
    return cur;
  };
  for (const r of regCfg.groups) {
    if (!hiddenSet.has(r.id)) ensureGroup({ id: r.id, name: r.name, order: r.order });
  }
  for (const ov of overrides.groups) {
    if (!hiddenSet.has(ov.id)) ensureGroup(ov);
  }
  if (groupMap.size === 0) {
    ensureGroup(regCfg.defaultGroup);
  }

  const resolveFallbackGroup = (): { id: string; name: string; order: number } => {
    if (!hiddenSet.has(regCfg.defaultGroup.id)) {
      const ov = overrideDefsById.get(regCfg.defaultGroup.id);
      return ov ?? regCfg.defaultGroup;
    }
    const first = [...groupMap.values()].sort((a, b) => a.order - b.order)[0];
    return first ? { id: first.id, name: first.name, order: first.order } : regCfg.defaultGroup;
  };
  const fallbackGrp = resolveFallbackGroup();

  const resolveEffectiveGroup = (
    canon: string,
    entry?: RegistryProjectEntry,
  ): { id: string; name: string; order: number } => {
    const manualId = overrides.projectGroupMap[canon];
    if (manualId && !hiddenSet.has(manualId) && groupMap.has(manualId)) {
      const hit = groupMap.get(manualId)!;
      return { id: hit.id, name: hit.name, order: hit.order };
    }
    let grp: { id: string; name: string; order: number } = fallbackGrp;
    if (entry) {
      grp = resolveGroupForRegistryEntry(entry, regCfg);
    } else {
      for (const rule of regCfg.groups) {
        if (
          rule.matchPathPrefix?.some(prefix => {
            const cp = canonicalPath(prefix);
            return canon === cp || canon.startsWith(cp + path.sep);
          })
        ) {
          grp = { id: rule.id, name: rule.name, order: rule.order };
          break;
        }
      }
    }
    if (hiddenSet.has(grp.id)) return fallbackGrp;
    const ov = overrideDefsById.get(grp.id);
    return ov ?? grp;
  };

  const matchedRegistryIds = new Set<string>();
  const projectLinks: Record<string, CockpitProjectGroupLink> = {};

  for (const proj of shoalProjects) {
    const canon = canonicalPath(proj.path);
    const entry = byCanonPath.get(canon);
    if (entry) matchedRegistryIds.add(entry.id);
    const grp = resolveEffectiveGroup(canon, entry);
    const bucket = ensureGroup(grp);
    bucket.projectIds.push(proj.id);
    projectLinks[proj.id] = {
      projectId: proj.id,
      groupId: bucket.id,
      groupName: bucket.name,
      ...(entry ? { registryId: entry.id } : {}),
      ...(entry?.stage ? { stage: entry.stage } : {}),
      ...(entry?.domain ? { domain: entry.domain } : {}),
    };
  }

  for (const entry of cfg.registryProjects) {
    if (matchedRegistryIds.has(entry.id)) continue;
    const canon = canonicalPath(entry.path);
    const grp = resolveEffectiveGroup(canon, entry);
    const bucket = ensureGroup(grp);
    const view: CockpitRegistryProjectView = {
      registryId: entry.id,
      name: entry.name,
      groupId: bucket.id,
      ...(entry.stage ? { stage: entry.stage } : {}),
      ...(entry.domain ? { domain: entry.domain } : {}),
      ...(entry.types.length ? { types: [...entry.types] } : {}),
      path: entry.path,
    };
    bucket.unregisteredProjects.push(view);
  }

  for (const grp of groupMap.values()) {
    const customOrder = overrides.groupProjectOrder[grp.id];
    if (customOrder && customOrder.length > 0 && grp.projectIds.length > 1) {
      const rank = new Map(customOrder.map((id, idx) => [id, idx]));
      grp.projectIds.sort((a, b) => {
        const ra = rank.get(a);
        const rb = rank.get(b);
        if (ra !== undefined && rb !== undefined) return ra - rb;
        if (ra !== undefined) return -1;
        if (rb !== undefined) return 1;
        return 0;
      });
    }
  }

  const groups = [...groupMap.values()]
    .filter(
      g =>
        !hiddenSet.has(g.id) &&
        (g.projectIds.length > 0 ||
          g.unregisteredProjects.length > 0 ||
          overrideDefsById.has(g.id) ||
          regCfg.groups.some(r => r.id === g.id)),
    )
    .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));

  return {
    hasProjectGroups: true,
    groups,
    projectLinks,
  };
}

export function toPlaybookView(pb: CockpitPlaybookConfig): CockpitPlaybookView {
  return {
    id: pb.id,
    name: pb.name,
    description: pb.description,
    groupId: pb.groupId,
    kind: pb.kind,
    riskLevel: pb.riskLevel,
    lockMode: pb.lockMode,
    ...(pb.approvalOnly ? { approvalOnly: true } : {}),
    allowMobile: pb.allowMobile,
    allowMobileApprove: pb.allowMobileApprove,
    ...(pb.agent ? { agent: pb.agent } : {}),
    ...(pb.model ? { model: pb.model } : {}),
    ...(pb.quotaGuard ? { quotaGuard: pb.quotaGuard } : {}),
    paramsSchema: pb.paramsSchema,
  };
}

// ---- Read-only compiled memory loader (deterministic, Prompt-Cache-safe, traversal-hardened) ----

export function resolveRegistryProjectIdByPath(
  projectPath: string,
  cfg: LoadedCockpitConfig,
): string | undefined {
  if (!projectPath || cfg.pathToRegistryId.size === 0) return undefined;
  const canon = canonicalPath(projectPath);
  const direct = cfg.pathToRegistryId.get(canon);
  if (direct) return direct;
  const primary = cfg.aliasToPrimaryPath.get(canon);
  if (primary) return cfg.pathToRegistryId.get(primary);
  return undefined;
}

function truncateUtf8ByCodePoints(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  let out = '';
  let used = 0;
  for (const ch of text) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (used + b > maxBytes) break;
    out += ch;
    used += b;
  }
  return out;
}

/**
 * Deterministically truncates text to fit strictly within `maxTotalBytes` UTF-8 bytes,
 * cutting only on whole-line boundaries whenever possible and appending a static marker
 * (zero dynamic timestamps to preserve LLM prompt caching).
 */
export function truncateCompiledMemoryDeterministically(
  text: string,
  maxTotalBytes: number,
): { text: string; truncated: boolean; totalBytes: number } {
  const normalized = text.replace(/\r\n/g, '\n').trim();
  const initialBytes = Buffer.byteLength(normalized, 'utf8');
  if (initialBytes <= maxTotalBytes) {
    return { text: normalized, truncated: false, totalBytes: initialBytes };
  }
  const marker = `\n\n> [已按 ${maxTotalBytes}B 上限确定性截断]`;
  const markerBytes = Buffer.byteLength(marker, 'utf8');
  const bodyBudget = Math.max(0, maxTotalBytes - markerBytes);
  const lines = normalized.split('\n');
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    const sepBytes = kept.length > 0 ? 1 : 0;
    const lineBytes = Buffer.byteLength(line, 'utf8');
    if (used + sepBytes + lineBytes > bodyBudget) break;
    kept.push(line);
    used += sepBytes + lineBytes;
  }
  let body = kept.join('\n').trimEnd();
  if (!body && bodyBudget > 0) {
    body = truncateUtf8ByCodePoints(lines[0] ?? '', bodyBudget).trimEnd();
  }
  const finalText = body ? `${body}${marker}` : truncateUtf8ByCodePoints(marker.trim(), maxTotalBytes);
  return {
    text: finalText,
    truncated: true,
    totalBytes: Buffer.byteLength(finalText, 'utf8'),
  };
}

function readSafeCompiledMemoryFile(
  dirReal: string,
  dirCanonPrefix: string,
  fileName: string,
  warnings: string[],
): string | null {
  if (!COMPILED_MEMORY_FILENAME_RE.test(fileName)) {
    warnings.push(`跳过非法编译记忆文件名：${fileName}`);
    return null;
  }
  const candidate = path.join(dirReal, fileName);
  try {
    fs.lstatSync(candidate);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    warnings.push(`无法读取编译记忆文件 ${fileName}：${(e as Error).message}`);
    return null;
  }

  let realFile: string;
  try {
    realFile = fs.realpathSync(candidate);
  } catch (e) {
    warnings.push(`编译记忆文件 ${fileName} 符号链接解析失败，已跳过：${(e as Error).message}`);
    return null;
  }

  const realCanon = canonicalPath(realFile);
  if (!realCanon.startsWith(dirCanonPrefix)) {
    warnings.push(`拦截越界编译记忆文件（符号链接或路径穿越）：${fileName}`);
    return null;
  }

  let st: fs.Stats;
  try {
    st = fs.statSync(realFile);
  } catch (e) {
    warnings.push(`无法检查编译记忆文件 ${fileName}：${(e as Error).message}`);
    return null;
  }
  if (!st.isFile()) {
    warnings.push(`跳过非常规文件编译记忆目标：${fileName}`);
    return null;
  }
  if (st.size > MAX_COMPILED_MEMORY_SINGLE_FILE_BYTES) {
    warnings.push(`编译记忆文件 ${fileName} 体积超过 ${MAX_COMPILED_MEMORY_SINGLE_FILE_BYTES} 字节上限，已跳过`);
    return null;
  }

  try {
    const content = fs.readFileSync(realFile, 'utf8').replace(/\r\n/g, '\n').trim();
    return content || null;
  } catch (e) {
    warnings.push(`读取编译记忆文件 ${fileName} 失败：${(e as Error).message}`);
    return null;
  }
}

export function loadCompiledMemoryForProject(
  projectPath: string,
  cfg: LoadedCockpitConfig,
): LoadedCompiledMemory | null {
  const memCfg = cfg.compiledMemory;
  if (!memCfg || !memCfg.enabled) return null;

  let dirReal: string;
  try {
    dirReal = fs.realpathSync(memCfg.dir);
    if (!fs.statSync(dirReal).isDirectory()) return null;
  } catch {
    // Missing directory or offline disk -> silent no-op (zero regression)
    return null;
  }

  const dirCanon = canonicalPath(dirReal);
  const dirCanonPrefix = dirCanon.endsWith(path.sep) ? dirCanon : `${dirCanon}${path.sep}`;
  const warnings: string[] = [];
  const sections: string[] = [];
  const files: string[] = [];

  // Fixed order: global.md first, then project-<id>.md
  const globalText = readSafeCompiledMemoryFile(dirReal, dirCanonPrefix, 'global.md', warnings);
  if (globalText) {
    sections.push(globalText);
    files.push('global.md');
  }

  const projectId = resolveRegistryProjectIdByPath(projectPath, cfg);
  if (projectId) {
    if (!COMPILED_MEMORY_PROJECT_ID_RE.test(projectId)) {
      warnings.push(`跳过含非法字符的项目编译记忆 ID：${projectId}`);
    } else {
      const projFile = `project-${projectId}.md`;
      const projText = readSafeCompiledMemoryFile(dirReal, dirCanonPrefix, projFile, warnings);
      if (projText) {
        sections.push(projText);
        files.push(projFile);
      }
    }
  }

  if (sections.length === 0) {
    if (warnings.length > 0) {
      return { text: '', projectId, files: [], totalBytes: 0, truncated: false, warnings };
    }
    return null;
  }

  const combined = sections.join('\n\n');
  const capped = truncateCompiledMemoryDeterministically(combined, memCfg.maxTotalBytes);
  if (capped.truncated) {
    warnings.push(
      `编译记忆（${files.join(' + ')}）超过 ${memCfg.maxTotalBytes} 字节上限，已按整行确定性截断`,
    );
  }
  return {
    text: capped.text,
    ...(projectId ? { projectId } : {}),
    files,
    totalBytes: capped.totalBytes,
    truncated: capped.truncated,
    warnings,
  };
}
