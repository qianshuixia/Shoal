import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PiOptimizeStatus } from '../shared/protocol.ts';

const RULE_MARKER = '终端清爽排版规范';
const BLOCK_START = '<!-- shoal-pi-optimize:start -->';
const BLOCK_END = '<!-- shoal-pi-optimize:end -->';

const SHOAL_PI_APPEND_SYSTEM_BLOCK = `${BLOCK_START}
# ${RULE_MARKER}（Shoal 一键优化）

1. **一屏控长与长文外置**：单次最终回复默认控制在一屏以内（3–5 行核心结论 + 紧凑表格或短列表，单条 \`<= 2\` 行，区块间留空行）；超过一屏的深度分析或长方案写入项目 \`.md\` 文件，聊天框只给结论与底部文件入口。
2. **严控反引号灰底块**：正文中禁止对普通日期、纯数字、百分比、状态词或普通英文专有名词滥用行内反引号；行内反引号仅限真实命令、配置键名、commit hash 或代码标识符，单段不超过 3 处。
3. **中文加粗防破损**：\`**加粗**\` 内部严禁包含全角括号 \`（）\`、引号 \`“”\` 或书名号（防 CommonMark 右侧边界判定失效在终端裸露 \`**\`；改为 \`**方案 A**（说明）\` 或两侧留半角空格）。
4. **本地文件链接集中置底**：严禁在正文句子中间穿插 \`file:///\` 链接（防 TUI 展开长路径蓝字下划线打断阅读）；正文只提简短文件名，完整绝对可点击 \`file:///\` 链接统一收纳在回复最底部的“相关文件”短列表中。
5. **阶段心跳与中文摘要**：连续执行多步工具时，每 4–5 个工具批次或切换阶段，在回复中附带 1 行 \`<= 40\` 字中文进展播报，严禁连续十余轮零文本静默执行。
${BLOCK_END}
`;

export class PiOptimizeError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function piAgentDir(): string {
  if (process.env.PI_CODING_AGENT_DIR) return path.resolve(process.env.PI_CODING_AGENT_DIR);
  return path.join(os.homedir(), '.pi', 'agent');
}

type JsonObject = Record<string, unknown>;

function isPlainObject(v: unknown): v is JsonObject {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function stripBom(text: string): string {
  return text.startsWith('\uFEFF') ? text.slice(1) : text;
}

function readJsonSafe(filePath: string): { exists: boolean; ok: boolean; data?: JsonObject } {
  if (!fs.existsSync(filePath)) return { exists: false, ok: true, data: {} };
  try {
    const raw = stripBom(fs.readFileSync(filePath, 'utf8'));
    if (!raw.trim()) return { exists: true, ok: true, data: {} };
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) return { exists: true, ok: false };
    return { exists: true, ok: true, data: parsed };
  } catch {
    return { exists: true, ok: false };
  }
}

function readJsonStrict(filePath: string, label: string): { exists: boolean; data: JsonObject } {
  const res = readJsonSafe(filePath);
  if (!res.ok) {
    throw new PiOptimizeError(400, `${label} JSON 格式损坏，已中止修改以保护原配置`);
  }
  return { exists: res.exists, data: res.data ?? {} };
}

function ensureBackup(filePath: string, backupsCreated: string[]): void {
  if (!fs.existsSync(filePath)) return;
  const bakPath = `${filePath}.shoal.bak`;
  if (!fs.existsSync(bakPath)) {
    fs.copyFileSync(filePath, bakPath);
    backupsCreated.push(bakPath);
  }
}

function writeFileAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp.${process.pid}.${Date.now()}`);
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function writeJsonAtomic(filePath: string, obj: JsonObject): void {
  writeFileAtomic(filePath, `${JSON.stringify(obj, null, 2)}\n`);
}

function checkCliSettings(settingsPath: string): PiOptimizeStatus['cliSettings'] {
  const res = readJsonSafe(settingsPath);
  if (!res.exists || !res.ok || !res.data) {
    return { optimized: false, path: settingsPath };
  }
  const cacheWarming = typeof res.data.cacheWarming === 'string' ? res.data.cacheWarming : undefined;
  const compaction = isPlainObject(res.data.compaction) ? res.data.compaction : undefined;
  const retry = isPlainObject(res.data.retry) ? res.data.retry : undefined;
  const compactionEnabled = typeof compaction?.enabled === 'boolean' ? compaction.enabled : undefined;
  const retryEnabled = typeof retry?.enabled === 'boolean' ? retry.enabled : undefined;
  const quietStartup = typeof res.data.quietStartup === 'boolean' ? res.data.quietStartup : undefined;
  const optimized =
    cacheWarming === 'idle' &&
    compactionEnabled === true &&
    retryEnabled === true &&
    quietStartup === true;
  return {
    optimized,
    path: settingsPath,
    ...(cacheWarming !== undefined ? { cacheWarming } : {}),
    ...(compactionEnabled !== undefined ? { compactionEnabled } : {}),
    ...(retryEnabled !== undefined ? { retryEnabled } : {}),
    ...(quietStartup !== undefined ? { quietStartup } : {}),
  };
}

function checkOutputRule(agentDir: string): PiOptimizeStatus['outputRule'] {
  const appendPath = path.join(agentDir, 'APPEND_SYSTEM.md');
  const agentsMdPath = path.join(agentDir, 'AGENTS.md');

  try {
    if (fs.existsSync(appendPath)) {
      const content = stripBom(fs.readFileSync(appendPath, 'utf8'));
      if (content.includes(RULE_MARKER)) {
        return { optimized: true, source: 'append_system', path: appendPath };
      }
    }
  } catch { /* ignore */ }

  try {
    if (fs.existsSync(agentsMdPath)) {
      const content = stripBom(fs.readFileSync(agentsMdPath, 'utf8'));
      if (content.includes(RULE_MARKER)) {
        return { optimized: true, source: 'agents_md', path: agentsMdPath };
      }
    }
  } catch { /* ignore */ }

  return { optimized: false, source: 'none', path: appendPath };
}

function buildStatus(
  cliSettings: PiOptimizeStatus['cliSettings'],
  outputRule: PiOptimizeStatus['outputRule'],
  appliedChanges?: string[],
  backupsCreated?: string[],
): PiOptimizeStatus {
  return {
    optimized: cliSettings.optimized && outputRule.optimized,
    cliSettings,
    outputRule,
    ...(appliedChanges ? { appliedChanges } : {}),
    ...(backupsCreated ? { backupsCreated } : {}),
  };
}

export function getPiOptimizeStatus(): PiOptimizeStatus {
  const dir = piAgentDir();
  return buildStatus(
    checkCliSettings(path.join(dir, 'settings.json')),
    checkOutputRule(dir),
  );
}

export function applyPiOptimize(): PiOptimizeStatus {
  const dir = piAgentDir();
  const settingsPath = path.join(dir, 'settings.json');
  const appendPath = path.join(dir, 'APPEND_SYSTEM.md');

  const appliedChanges: string[] = [];
  const backupsCreated: string[] = [];

  // 1. Validate settings.json before any writes
  const settingsRead = readJsonStrict(settingsPath, 'Pi CLI settings.json');
  const currentSettings = checkCliSettings(settingsPath);
  if (!currentSettings.optimized) {
    ensureBackup(settingsPath, backupsCreated);
    const nextSettings: JsonObject = { ...settingsRead.data };
    if (nextSettings.cacheWarming !== 'idle') {
      nextSettings.cacheWarming = 'idle';
      appliedChanges.push('已开启 cacheWarming: "idle" 提示词缓存预热');
    }
    const curCompaction = isPlainObject(nextSettings.compaction) ? nextSettings.compaction : {};
    if (curCompaction.enabled !== true) {
      nextSettings.compaction = { ...curCompaction, enabled: true };
      appliedChanges.push('已启用自动上下文压缩 (compaction.enabled)');
    }
    const curRetry = isPlainObject(nextSettings.retry) ? nextSettings.retry : {};
    if (curRetry.enabled !== true) {
      nextSettings.retry = { ...curRetry, enabled: true };
      appliedChanges.push('已启用自动重试 (retry.enabled)');
    }
    if (nextSettings.quietStartup !== true) {
      nextSettings.quietStartup = true;
      appliedChanges.push('已开启 quietStartup 精简启动');
    }
    writeJsonAtomic(settingsPath, nextSettings);
  }

  // 2. Output formatting & heartbeat rule in APPEND_SYSTEM.md (non-destructive marker block)
  const currentRule = checkOutputRule(dir);
  if (!currentRule.optimized) {
    ensureBackup(appendPath, backupsCreated);
    const existing = fs.existsSync(appendPath) ? stripBom(fs.readFileSync(appendPath, 'utf8')) : '';
    const startIdx = existing.indexOf(BLOCK_START);
    const endIdx = existing.indexOf(BLOCK_END);
    let nextContent: string;
    if (startIdx >= 0 && endIdx > startIdx) {
      const before = existing.slice(0, startIdx).trimEnd();
      const after = existing.slice(endIdx + BLOCK_END.length).trimStart();
      nextContent = [before, SHOAL_PI_APPEND_SYSTEM_BLOCK.trimEnd(), after].filter(Boolean).join('\n\n') + '\n';
    } else {
      nextContent = existing.trimEnd()
        ? `${existing.trimEnd()}\n\n${SHOAL_PI_APPEND_SYSTEM_BLOCK}`
        : SHOAL_PI_APPEND_SYSTEM_BLOCK;
    }
    writeFileAtomic(appendPath, nextContent);
    appliedChanges.push('已写入 APPEND_SYSTEM.md 终端清爽排版与阶段心跳规范');
  }

  return buildStatus(
    checkCliSettings(settingsPath),
    checkOutputRule(dir),
    appliedChanges,
    backupsCreated,
  );
}
