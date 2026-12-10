import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import type { AgentKind, CliModelCatalog, CliModelOption, ReasoningEffort } from '../shared/protocol.ts';
import { AGY_MODELS, isValidAgyModel, isValidReasoningEffort } from '../shared/protocol.ts';
import { resolveAgy, resolvePi } from './agents.ts';
import { buildSafeProcessLaunch } from './cliRegistry.ts';

const CLAUDE_EFFORTS: ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const AGY_EFFORTS: ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const PI_EFFORTS: ReasoningEffort[] = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
const CODEX_FALLBACK_EFFORTS: ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const CACHE_TTL_MS = 60_000;

interface CacheEntry {
  catalog: CliModelCatalog;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry>();

export function clearCliModelCache(agent?: AgentKind): void {
  if (agent) cache.delete(agent);
  else cache.clear();
}

function asEffort(v: unknown): ReasoningEffort | undefined {
  if (typeof v !== 'string') return undefined;
  const s = v.trim().toLowerCase();
  return s && isValidReasoningEffort(s) ? (s as ReasoningEffort) : undefined;
}

function normalizeEfforts(list: unknown): ReasoningEffort[] | undefined {
  if (!Array.isArray(list)) return undefined;
  const out: ReasoningEffort[] = [];
  for (const item of list) {
    const raw = typeof item === 'string' ? item : (item && typeof item === 'object' ? (item as { effort?: unknown }).effort : undefined);
    const eff = asEffort(raw);
    if (eff && !out.includes(eff)) out.push(eff);
  }
  return out.length > 0 ? out : undefined;
}

function readJsonSafe(file: string): Record<string, unknown> | null {
  try {
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// Parse top-level `key = "value"` entries in ~/.codex/config.toml (stopping at the first `[section]` header).
function parseCodexTopLevelToml(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return out;
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('[')) break;
    const m = trimmed.match(/^([a-zA-Z0-9_.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/);
    if (m) out[m[1]] = m[2] ?? m[3] ?? '';
  }
  return out;
}

function agyTierFromSlug(slug: string): ReasoningEffort | undefined {
  const m = slug.match(/-(low|medium|high|xhigh|max)$/i);
  return m ? asEffort(m[1]) : undefined;
}

function agyGroupOf(slug: string): string {
  if (slug.startsWith('gemini-pro-orchestrator')) return 'Orchestrator 编排';
  if (slug.startsWith('claude-')) return '3p Claude 共享池';
  if (slug.startsWith('gpt-')) return '3p GPT 共享池';
  if (slug.startsWith('gemini-')) return 'Gemini 4';
  return '其他模型';
}

export function parseAgyModelsOutput(stdout: string): CliModelOption[] {
  const descBySlug = new Map(AGY_MODELS.map((m) => [m.slug, m.desc]));
  const seen = new Set<string>();
  const out: CliModelOption[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^fetching\b/i.test(line)) continue;
    const tabIdx = line.indexOf('\t');
    let slug = '';
    let label = '';
    if (tabIdx > 0) {
      slug = line.slice(0, tabIdx).trim();
      label = line.slice(tabIdx + 1).trim();
    } else {
      const m = line.match(/^([a-zA-Z0-9][a-zA-Z0-9._-]+)\s{2,}(.+)$/);
      if (!m) continue;
      slug = m[1].trim();
      label = m[2].trim();
    }
    if (!slug || seen.has(slug) || !isValidAgyModel(slug)) continue;
    seen.add(slug);
    const tier = agyTierFromSlug(slug);
    const is3pClaude = slug.startsWith('claude-');
    out.push({
      slug,
      label: is3pClaude && !label.includes('3p') ? `${label} · 3p 池` : (label || slug),
      desc: descBySlug.get(slug),
      group: agyGroupOf(slug),
      supportedEfforts: AGY_EFFORTS,
      ...(tier ? { defaultEffort: tier, effortBakedIn: true } : {}),
    });
  }
  return out;
}

function runAgyModels(agyBin: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const safe = buildSafeProcessLaunch(agyBin, ['models']);
    const opts = {
      timeout: 8000,
      maxBuffer: 512 * 1024,
      windowsHide: true,
      ...(typeof safe.args === 'string' ? { windowsVerbatimArguments: true } : {}),
    };
    const args = typeof safe.args === 'string' ? [safe.args] : safe.args;
    execFile(safe.file, args, opts as Parameters<typeof execFile>[2], (err, stdout) => {
      if (err) return reject(err);
      resolve(typeof stdout === 'string' ? stdout : String(stdout ?? ''));
    });
  });
}

async function discoverAgyCatalog(opts: DiscoverOptions): Promise<CliModelCatalog> {
  const now = Date.now();
  const agyDir = opts.env?.AGY_CONFIG_DIR ?? process.env.AGY_CONFIG_DIR ?? path.join(os.homedir(), '.gemini', 'antigravity-cli');
  const settings = readJsonSafe(path.join(agyDir, 'settings.json'));
  const currentDefaultModel = typeof settings?.model === 'string' && settings.model.trim() ? settings.model.trim() : undefined;

  let liveModels: CliModelOption[] = [];
  let source: CliModelCatalog['source'] = 'curated';
  let sourceNote = '内置 Antigravity 推荐目录';
  try {
    const stdout = opts.agyRunner
      ? await opts.agyRunner()
      : await runAgyModels(resolveAgy() ?? 'agy');
    liveModels = parseAgyModelsOutput(stdout);
    if (liveModels.length > 0) {
      source = 'live';
      sourceNote = '来自本机 agy models 实时列表';
    }
  } catch {
    // Fall back gracefully to curated AGY_MODELS
  }

  const models: CliModelOption[] = liveModels.length > 0
    ? liveModels
    : AGY_MODELS.filter((m) => m.slug !== '').map((m) => {
      const tier = agyTierFromSlug(m.slug);
      return {
        slug: m.slug,
        label: m.label,
        desc: m.desc,
        group: agyGroupOf(m.slug),
        supportedEfforts: AGY_EFFORTS,
        ...(tier ? { defaultEffort: tier, effortBakedIn: true } : {}),
      };
    });

  return {
    agent: 'agy',
    source,
    sourceNote,
    currentDefaultModel,
    supportsEffort: true,
    supportedEfforts: AGY_EFFORTS,
    models,
    allowCustomModel: true,
    fetchedAt: now,
  };
}

interface RawCodexCatalogEntry {
  slug?: unknown;
  display_name?: unknown;
  description?: unknown;
  default_reasoning_level?: unknown;
  supported_reasoning_levels?: unknown;
  visibility?: unknown;
}

function readCodexModelsFile(file: string, group: string, includeHidden: boolean, activeSlug?: string): CliModelOption[] {
  const parsed = readJsonSafe(file);
  const rawList = Array.isArray(parsed?.models) ? (parsed.models as RawCodexCatalogEntry[]) : [];
  const out: CliModelOption[] = [];
  for (const m of rawList) {
    if (!m || typeof m !== 'object') continue;
    const slug = typeof m.slug === 'string' ? m.slug.trim() : '';
    if (!slug) continue;
    const vis = typeof m.visibility === 'string' ? m.visibility.trim().toLowerCase() : '';
    if (!includeHidden && vis === 'hide' && slug !== activeSlug) continue;
    const displayName = typeof m.display_name === 'string' && m.display_name.trim() ? m.display_name.trim() : slug;
    const desc = typeof m.description === 'string' && m.description.trim() ? m.description.trim() : undefined;
    const defaultEffort = asEffort(m.default_reasoning_level);
    const supportedEfforts = normalizeEfforts(m.supported_reasoning_levels);
    out.push({
      slug,
      label: displayName === slug ? slug : `${displayName} (${slug})`,
      desc,
      group,
      ...(supportedEfforts ? { supportedEfforts } : {}),
      ...(defaultEffort ? { defaultEffort } : {}),
    });
  }
  return out;
}

function discoverCodexCatalog(opts: DiscoverOptions): CliModelCatalog {
  const now = Date.now();
  const codexHome = opts.env?.CODEX_HOME ?? process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex');
  const toml = parseCodexTopLevelToml(path.join(codexHome, 'config.toml'));
  const currentDefaultModel = toml.model || undefined;
  const currentDefaultEffort = asEffort(toml.model_reasoning_effort);
  const provider = toml.model_provider || undefined;
  const catalogRel = toml.model_catalog_json || undefined;

  const seen = new Set<string>();
  const models: CliModelOption[] = [];
  const notes: string[] = [];

  const pushUnique = (list: CliModelOption[]) => {
    for (const item of list) {
      if (seen.has(item.slug)) continue;
      seen.add(item.slug);
      models.push(item);
    }
  };

  if (catalogRel) {
    const catalogPath = path.isAbsolute(catalogRel) ? catalogRel : path.join(codexHome, catalogRel);
    const groupLabel = provider ? `当前配置目录（${provider}）` : `自定义目录（${path.basename(catalogRel)}）`;
    const fromCatalog = readCodexModelsFile(catalogPath, groupLabel, true, currentDefaultModel);
    if (fromCatalog.length > 0) {
      pushUnique(fromCatalog);
      notes.push(path.basename(catalogRel));
    }
  }

  const cachePath = path.join(codexHome, 'models_cache.json');
  const fromCache = readCodexModelsFile(cachePath, 'Codex 官方缓存', false, currentDefaultModel);
  if (fromCache.length > 0) {
    pushUnique(fromCache);
    notes.push('models_cache.json');
  }

  if (currentDefaultModel && !seen.has(currentDefaultModel)) {
    seen.add(currentDefaultModel);
    models.unshift({
      slug: currentDefaultModel,
      label: `${currentDefaultModel}（config.toml 默认）`,
      group: '当前配置',
      supportedEfforts: CODEX_FALLBACK_EFFORTS,
      ...(currentDefaultEffort ? { defaultEffort: currentDefaultEffort } : {}),
    });
  }

  let source: CliModelCatalog['source'] = models.length > 0 ? 'config' : 'curated';
  if (models.length === 0) {
    models.push(
      { slug: 'gpt-6-luna', label: 'GPT-6-Luna', group: 'Codex 常用模型', supportedEfforts: CODEX_FALLBACK_EFFORTS, defaultEffort: 'medium' },
      { slug: 'gpt-5.6-terra', label: 'GPT-5.6-Terra', group: 'Codex 常用模型', supportedEfforts: [...CODEX_FALLBACK_EFFORTS, 'ultra'], defaultEffort: 'medium' },
      { slug: 'gpt-5.6-luna', label: 'GPT-5.6-Luna', group: 'Codex 常用模型', supportedEfforts: CODEX_FALLBACK_EFFORTS, defaultEffort: 'medium' },
    );
  }

  return {
    agent: 'codex',
    source,
    sourceNote: notes.length > 0 ? `来自 ~/.codex/${notes.join(' + ')}` : '内置 Codex 常用模型',
    currentDefaultModel,
    currentDefaultEffort,
    supportsEffort: true,
    supportedEfforts: CODEX_FALLBACK_EFFORTS,
    models,
    allowCustomModel: true,
    fetchedAt: now,
  };
}

function prettyClaudeLabel(slug: string): string {
  const m = slug.match(/^claude-([a-z]+)-(\d+)-(\d+)(?:-(.+))?$/i);
  if (!m) return slug;
  const family = m[1][0].toUpperCase() + m[1].slice(1).toLowerCase();
  return `Claude ${family} ${m[2]}.${m[3]}${m[4] ? ` (${m[4]})` : ''}`;
}

function discoverClaudeCatalog(opts: DiscoverOptions): CliModelCatalog {
  const now = Date.now();
  const claudeDir = opts.env?.CLAUDE_CONFIG_DIR ?? process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude');
  const mainSettings = readJsonSafe(path.join(claudeDir, 'settings.json'));
  const localSettings = readJsonSafe(path.join(claudeDir, 'settings.local.json'));

  const envObj = (localSettings?.env ?? mainSettings?.env) as Record<string, unknown> | undefined;
  const envModel = typeof envObj?.ANTHROPIC_MODEL === 'string' && envObj.ANTHROPIC_MODEL.trim() ? envObj.ANTHROPIC_MODEL.trim() : undefined;
  const settingsModel =
    (typeof localSettings?.model === 'string' && localSettings.model.trim() ? localSettings.model.trim() : undefined)
    ?? (typeof mainSettings?.model === 'string' && mainSettings.model.trim() ? mainSettings.model.trim() : undefined)
    ?? envModel;
  const currentDefaultEffort =
    asEffort(localSettings?.effortLevel)
    ?? asEffort(mainSettings?.effortLevel);

  const seen = new Set<string>();
  const models: CliModelOption[] = [];
  let hasConfigModels = false;

  const addModelSettings = (settingsObj: Record<string, unknown> | null) => {
    const ms = settingsObj?.modelSettings;
    if (!ms || typeof ms !== 'object' || Array.isArray(ms)) return;
    for (const [slug, cfg] of Object.entries(ms as Record<string, unknown>)) {
      const clean = slug.trim();
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      hasConfigModels = true;
      const eff = cfg && typeof cfg === 'object' ? asEffort((cfg as { effortLevel?: unknown }).effortLevel) : undefined;
      const pretty = prettyClaudeLabel(clean);
      models.push({
        slug: clean,
        label: pretty === clean ? clean : `${pretty} (${clean})`,
        group: '本机已配置模型',
        supportedEfforts: CLAUDE_EFFORTS,
        ...(eff ? { defaultEffort: eff } : {}),
      });
    }
  };

  addModelSettings(localSettings);
  addModelSettings(mainSettings);

  if (settingsModel && !seen.has(settingsModel)) {
    seen.add(settingsModel);
    hasConfigModels = true;
    models.unshift({
      slug: settingsModel,
      label: `${prettyClaudeLabel(settingsModel)}（当前默认）`,
      group: '本机已配置模型',
      supportedEfforts: CLAUDE_EFFORTS,
      ...(currentDefaultEffort ? { defaultEffort: currentDefaultEffort } : {}),
    });
  }

  const builtinAliases: CliModelOption[] = [
    { slug: 'opus', label: 'Opus · 最新旗舰别名', desc: 'Claude Code 内置别名，自动指向最新 Opus 模型', group: '内置别名', supportedEfforts: CLAUDE_EFFORTS },
    { slug: 'sonnet', label: 'Sonnet · 最新均衡别名', desc: 'Claude Code 内置别名，兼顾编码质量与速度', group: '内置别名', supportedEfforts: CLAUDE_EFFORTS },
    { slug: 'haiku', label: 'Haiku · 最新轻量别名', desc: 'Claude Code 内置别名，适合高频轻量任务', group: '内置别名', supportedEfforts: CLAUDE_EFFORTS },
    { slug: 'fable', label: 'Fable · 别名', desc: 'Claude Code 内置模型别名', group: '内置别名', supportedEfforts: CLAUDE_EFFORTS },
  ];
  for (const a of builtinAliases) {
    if (!seen.has(a.slug)) {
      seen.add(a.slug);
      models.push(a);
    }
  }

  return {
    agent: 'claude',
    source: hasConfigModels ? 'config' : 'curated',
    sourceNote: hasConfigModels ? '来自 ~/.claude/settings.json 与内置别名' : 'Claude Code 内置模型别名',
    currentDefaultModel: settingsModel,
    currentDefaultEffort,
    supportsEffort: true,
    supportedEfforts: CLAUDE_EFFORTS,
    models,
    allowCustomModel: true,
    fetchedAt: now,
  };
}

export function parsePiModelsOutput(stdout: string): CliModelOption[] {
  const seen = new Set<string>();
  const out: CliModelOption[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^provider\s+model\b/i.test(line) || /^[-=]+$/.test(line)) continue;
    const cols = line.split(/\s{2,}/).map((c) => c.trim()).filter(Boolean);
    if (cols.length < 2) continue;
    const [provider, modelId, context, maxOut, thinking, images] = cols;
    if (!provider || !modelId || provider.toLowerCase() === 'provider') continue;
    const slug = `${provider}/${modelId}`;
    if (seen.has(slug)) continue;
    seen.add(slug);
    const supportsThinking = thinking?.toLowerCase() === 'yes';
    const descParts: string[] = [];
    if (context) descParts.push(`上下文 ${context}`);
    if (maxOut) descParts.push(`输出 ${maxOut}`);
    if (images?.toLowerCase() === 'yes') descParts.push('支持图片');
    out.push({
      slug,
      label: modelId,
      ...(descParts.length ? { desc: descParts.join(' · ') } : {}),
      group: provider,
      ...(supportsThinking ? { supportedEfforts: PI_EFFORTS } : {}),
    });
  }
  return out;
}

function runPiListModels(env: Record<string, string | undefined>): Promise<string> {
  const resolved = resolvePi({ env });
  if (!resolved) return Promise.resolve('');
  const safe = buildSafeProcessLaunch(resolved, ['--list-models']);
  if (typeof safe.args === 'string') return Promise.resolve('');
  return new Promise((resolve) => {
    execFile(
      safe.file,
      safe.args as string[],
      { timeout: 6000, maxBuffer: 512 * 1024, windowsHide: true, env: { ...process.env, ...env } },
      (err, stdout) => {
        if (err && !stdout) resolve('');
        else resolve(String(stdout ?? ''));
      },
    );
  });
}

async function discoverPiCatalog(opts: DiscoverOptions): Promise<CliModelCatalog> {
  const env = opts.env ?? process.env;
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const piDir = env.PI_CODING_AGENT_DIR || path.join(home, '.pi', 'agent');
  const settings = readJsonSafe(path.join(piDir, 'settings.json'));
  const defProvider = typeof settings?.defaultProvider === 'string' ? settings.defaultProvider.trim() : '';
  const defModel = typeof settings?.defaultModel === 'string' ? settings.defaultModel.trim() : '';
  const currentDefaultModel = defModel
    ? (defProvider && !defModel.includes('/') ? `${defProvider}/${defModel}` : defModel)
    : undefined;
  const rawThinking = typeof settings?.defaultThinkingLevel === 'string' ? settings.defaultThinkingLevel.trim().toLowerCase() : '';
  const currentDefaultEffort = rawThinking === 'off' ? 'none' : asEffort(rawThinking);

  let liveModels: CliModelOption[] = [];
  try {
    const stdout = opts.piRunner ? await opts.piRunner() : await runPiListModels(env);
    liveModels = parsePiModelsOutput(stdout);
  } catch { /* fall back to settings */ }

  const models: CliModelOption[] = [...liveModels];
  if (currentDefaultModel && !models.some((m) => m.slug === currentDefaultModel)) {
    models.unshift({
      slug: currentDefaultModel,
      label: currentDefaultModel,
      desc: '当前 ~/.pi/agent/settings.json 默认模型',
      group: '本机已配置模型',
      supportedEfforts: PI_EFFORTS,
      ...(currentDefaultEffort ? { defaultEffort: currentDefaultEffort } : {}),
    });
  }

  return {
    agent: 'pi',
    source: liveModels.length > 0 ? 'live' : (currentDefaultModel ? 'config' : 'curated'),
    sourceNote: liveModels.length > 0
      ? `来自 pi --list-models 实时探测（共 ${liveModels.length} 个可用模型）`
      : '来自 ~/.pi/agent/settings.json（可手动输入 provider/model）',
    currentDefaultModel,
    currentDefaultEffort,
    supportsEffort: true,
    supportedEfforts: PI_EFFORTS,
    models,
    allowCustomModel: true,
    fetchedAt: Date.now(),
  };
}

function discoverOtherCatalog(agent: AgentKind): CliModelCatalog {
  const now = Date.now();
  if (agent === 'fake') {
    return {
      agent: 'fake',
      source: 'curated',
      sourceNote: '测试模拟 CLI',
      supportsEffort: true,
      supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
      models: [
        { slug: 'fake-pro', label: 'Fake Pro (测试旗舰)', group: '测试模型', supportedEfforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' },
        { slug: 'fake-fast', label: 'Fake Fast (测试轻量)', group: '测试模型', supportedEfforts: ['low', 'medium'], defaultEffort: 'low' },
      ],
      allowCustomModel: true,
      fetchedAt: now,
    };
  }
  if (agent === 'gemini') {
    return {
      agent: 'gemini',
      source: 'curated',
      sourceNote: 'Gemini CLI 常用模型',
      supportsEffort: false,
      supportedEfforts: [],
      models: [
        { slug: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', group: 'Gemini CLI' },
        { slug: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', group: 'Gemini CLI' },
      ],
      allowCustomModel: true,
      fetchedAt: now,
    };
  }
  return {
    agent,
    source: 'curated',
    sourceNote: '通用 CLI（可手动输入模型标识）',
    supportsEffort: false,
    supportedEfforts: [],
    models: [],
    allowCustomModel: true,
    fetchedAt: now,
  };
}

export interface DiscoverOptions {
  refresh?: boolean;
  env?: Record<string, string | undefined>;
  agyRunner?: () => Promise<string>;
  piRunner?: () => Promise<string>;
}

export async function discoverCliModels(agent: AgentKind, opts: DiscoverOptions = {}): Promise<CliModelCatalog> {
  const useCache = !opts.refresh && !opts.env && !opts.agyRunner && !opts.piRunner;
  if (useCache) {
    const hit = cache.get(agent);
    if (hit && hit.expiresAt > Date.now()) return hit.catalog;
  }

  let catalog: CliModelCatalog;
  if (agent === 'agy') catalog = await discoverAgyCatalog(opts);
  else if (agent === 'codex') catalog = discoverCodexCatalog(opts);
  else if (agent === 'claude') catalog = discoverClaudeCatalog(opts);
  else if (agent === 'pi') catalog = await discoverPiCatalog(opts);
  else catalog = discoverOtherCatalog(agent);

  if (useCache) {
    if (cache.size >= 16 && !cache.has(agent)) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) cache.delete(oldestKey);
    }
    cache.set(agent, { catalog, expiresAt: Date.now() + CACHE_TTL_MS });
  }
  return catalog;
}
