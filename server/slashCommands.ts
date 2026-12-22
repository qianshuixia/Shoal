import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentKind, SlashCommandItem, SlashCommandSource, SlashCommandsResult } from '../shared/protocol.ts';

const CACHE_TTL_MS = 10_000;
const MAX_SCAN_DEPTH = 3;
const MAX_ITEMS_PER_SOURCE = 120;
const MAX_HEAD_BYTES = 4096;
const MAX_DESC_CHARS = 84;

const CLAUDE_BUILTINS: readonly SlashCommandItem[] = [
  { name: 'compact', description: '压缩当前对话上下文，释放窗口额度', source: 'builtin', behavior: 'control', argHint: '[保留重点]' },
  { name: 'clear', description: '清空当前对话历史，重新开始', source: 'builtin', behavior: 'control' },
  { name: 'model', description: '切换当前会话使用的模型', source: 'builtin', behavior: 'terminal', argHint: '[模型名]' },
  { name: 'plan', description: '进入或切换规划模式，先出方案再动手', source: 'builtin', behavior: 'chat', argHint: '[任务说明]' },
  { name: 'review', description: '审查当前代码改动或 PR', source: 'builtin', behavior: 'chat', argHint: '[PR/范围]' },
  { name: 'init', description: '扫描项目并生成 CLAUDE.md 指引', source: 'builtin', behavior: 'chat' },
  { name: 'cost', description: '查看当前会话的 Token 与费用统计', source: 'builtin', behavior: 'terminal' },
  { name: 'context', description: '查看当前上下文占用明细', source: 'builtin', behavior: 'terminal' },
  { name: 'status', description: '查看当前账号、模型与会话状态', source: 'builtin', behavior: 'terminal' },
  { name: 'permissions', description: '查看或调整工具权限规则', source: 'builtin', behavior: 'terminal' },
  { name: 'config', description: '打开 Claude Code 设置面板', source: 'builtin', behavior: 'terminal' },
  { name: 'mcp', description: '查看或管理已连接的 MCP 服务器', source: 'builtin', behavior: 'terminal' },
  { name: 'agents', description: '查看或管理子代理配置', source: 'builtin', behavior: 'terminal' },
  { name: 'hooks', description: '查看当前生效的 Hooks 配置', source: 'builtin', behavior: 'terminal' },
  { name: 'memory', description: '查看或编辑 CLAUDE.md 记忆文件', source: 'builtin', behavior: 'terminal' },
  { name: 'skills', description: '列出当前可用的 Skills', source: 'builtin', behavior: 'terminal' },
  { name: 'resume', description: '选择并恢复历史会话', source: 'builtin', behavior: 'terminal' },
  { name: 'rewind', description: '回退对话或代码检查点', source: 'builtin', behavior: 'terminal' },
  { name: 'rename', description: '重命名当前会话', source: 'builtin', behavior: 'control', argHint: '<新名称>' },
  { name: 'export', description: '导出当前对话内容', source: 'builtin', behavior: 'terminal' },
  { name: 'effort', description: '调整推理思考深度档位', source: 'builtin', behavior: 'terminal', argHint: '[low|medium|high]' },
  { name: 'fast', description: '开关快速输出模式', source: 'builtin', behavior: 'control' },
  { name: 'usage', description: '查看订阅配额使用情况', source: 'builtin', behavior: 'terminal' },
  { name: 'doctor', description: '检查 Claude Code 安装与环境健康度', source: 'builtin', behavior: 'terminal' },
  { name: 'vim', description: '切换 Vim 输入模式', source: 'builtin', behavior: 'control' },
  { name: 'help', description: '查看所有可用命令与快捷键帮助', source: 'builtin', behavior: 'terminal' },
  { name: 'login', description: '切换或重新登录账号', source: 'builtin', behavior: 'terminal' },
  { name: 'logout', description: '退出当前登录账号', source: 'builtin', behavior: 'terminal' },
  { name: 'exit', description: '退出当前 CLI 会话', source: 'builtin', behavior: 'control' },
];

const CODEX_BUILTINS: readonly SlashCommandItem[] = [
  { name: 'compact', description: '压缩当前对话上下文，释放窗口额度', source: 'builtin', behavior: 'control' },
  { name: 'new', description: '在当前终端开启新对话', source: 'builtin', behavior: 'control' },
  { name: 'clear', description: '清空当前终端对话内容', source: 'builtin', behavior: 'control' },
  { name: 'model', description: '切换模型与推理档位', source: 'builtin', behavior: 'terminal', argHint: '[模型名]' },
  { name: 'plan', description: '进入规划模式，先对齐方案', source: 'builtin', behavior: 'chat', argHint: '[任务说明]' },
  { name: 'review', description: '评审当前工作区改动或分支 diff', source: 'builtin', behavior: 'chat', argHint: '[说明]' },
  { name: 'diff', description: '查看当前 Git 变更摘要', source: 'builtin', behavior: 'terminal' },
  { name: 'status', description: '查看当前会话、模型、配额与目录状态', source: 'builtin', behavior: 'terminal' },
  { name: 'approvals', description: '切换命令与文件写入审批策略', source: 'builtin', behavior: 'terminal' },
  { name: 'permissions', description: '查看或调整沙箱与权限设置', source: 'builtin', behavior: 'terminal' },
  { name: 'mcp', description: '查看已配置的 MCP 工具服务器', source: 'builtin', behavior: 'terminal' },
  { name: 'skills', description: '查看当前可用的 Skills', source: 'builtin', behavior: 'terminal' },
  { name: 'init', description: '为当前仓库生成 AGENTS.md 说明', source: 'builtin', behavior: 'chat' },
  { name: 'resume', description: '恢复历史会话', source: 'builtin', behavior: 'terminal' },
  { name: 'fork', description: '从当前节点分叉出一条新会话', source: 'builtin', behavior: 'terminal' },
  { name: 'mention', description: '在输入中引用项目文件', source: 'builtin', behavior: 'terminal' },
  { name: 'help', description: '查看 Codex CLI 帮助与命令列表', source: 'builtin', behavior: 'terminal' },
  { name: 'quit', description: '退出当前 Codex 会话', source: 'builtin', behavior: 'control' },
];

const AGY_BUILTINS: readonly SlashCommandItem[] = [
  { name: 'compact', description: '压缩当前上下文，释放对话窗口', source: 'builtin', behavior: 'control' },
  { name: 'clear', description: '清空当前对话历史', source: 'builtin', behavior: 'control' },
  { name: 'model', description: '切换当前会话使用的模型与档位', source: 'builtin', behavior: 'terminal', argHint: '[模型名]' },
  { name: 'plan', description: '先做详细分步规划，再执行改动', source: 'builtin', behavior: 'chat', argHint: '<任务描述>' },
  { name: 'goal', description: '启动长程目标模式，持续推进直至完成', source: 'builtin', behavior: 'chat', argHint: '<目标描述>' },
  { name: 'boost', description: '开启深度思考、多视角规划与严格验证', source: 'builtin', behavior: 'chat', argHint: '<复杂任务>' },
  { name: 'grill-me', description: '通过交互式追问把设计决策对齐清楚', source: 'builtin', behavior: 'chat', argHint: '[主题]' },
  { name: 'teamwork', description: '组织多智能体协同完成大型任务', source: 'builtin', behavior: 'chat', argHint: '<任务描述>' },
  { name: 'swarm', description: '启动或管理共享看板多智能体 Swarm', source: 'builtin', behavior: 'chat', argHint: '[任务描述]' },
  { name: 'learn', description: '把本次纠偏或经验沉淀为持久化规则', source: 'builtin', behavior: 'chat', argHint: '[要点]' },
  { name: 'browser', description: '启用浏览器检索或网页操作', source: 'builtin', behavior: 'chat', argHint: '<任务>' },
  { name: 'schedule', description: '设置定时提醒或周期性任务', source: 'builtin', behavior: 'chat', argHint: '<计划>' },
  { name: 'artifact', description: '查看当前会话生成的 Artifact 文档', source: 'builtin', behavior: 'terminal' },
  { name: 'status', description: '查看当前会话与配额状态', source: 'builtin', behavior: 'terminal' },
  { name: 'resume', description: '恢复历史会话', source: 'builtin', behavior: 'terminal' },
  { name: 'mcp', description: '查看或管理 MCP 工具服务器', source: 'builtin', behavior: 'terminal' },
  { name: 'skills', description: '查看已加载的 Skills 列表', source: 'builtin', behavior: 'terminal' },
  { name: 'rules', description: '查看当前生效的规则文件', source: 'builtin', behavior: 'terminal' },
  { name: 'help', description: '查看 Antigravity CLI 命令帮助', source: 'builtin', behavior: 'terminal' },
  { name: 'exit', description: '退出当前 CLI 会话', source: 'builtin', behavior: 'control' },
];

const PI_BUILTINS: readonly SlashCommandItem[] = [
  { name: 'compact', description: '压缩当前对话上下文', source: 'builtin', behavior: 'control', argHint: '[保留重点说明]' },
  { name: 'model', description: '切换当前模型', source: 'builtin', behavior: 'terminal', argHint: '[provider/model]' },
  { name: 'thinking', description: '切换推理思考档位', source: 'builtin', behavior: 'terminal', argHint: '[off|minimal|low|medium|high|xhigh|max]' },
  { name: 'new', description: '开启新的 Pi 会话', source: 'builtin', behavior: 'control' },
  { name: 'resume', description: '选择并恢复历史会话', source: 'builtin', behavior: 'terminal' },
  { name: 'session', description: '查看当前会话信息、Token 与费用统计', source: 'builtin', behavior: 'terminal' },
  { name: 'name', description: '查看或设置会话显示名称', source: 'builtin', behavior: 'terminal', argHint: '[会话名称]' },
  { name: 'tree', description: '浏览与切换会话分支树', source: 'builtin', behavior: 'terminal' },
  { name: 'fork', description: '从历史消息分叉出新会话', source: 'builtin', behavior: 'terminal' },
  { name: 'clone', description: '克隆当前会话分支', source: 'builtin', behavior: 'terminal' },
  { name: 'copy', description: '复制最后一条助手回复', source: 'builtin', behavior: 'terminal' },
  { name: 'export', description: '导出会话为 HTML 或 JSONL', source: 'builtin', behavior: 'terminal', argHint: '[输出路径]' },
  { name: 'mcp', description: '管理 MCP 服务器与工具暴露', source: 'builtin', behavior: 'terminal' },
  { name: 'trust', description: '保存当前目录的项目信任决策', source: 'builtin', behavior: 'terminal' },
  { name: 'reload', description: '重新加载扩展、Skills、模板与上下文文件', source: 'builtin', behavior: 'control' },
  { name: 'settings', description: '打开 Pi 设置菜单', source: 'builtin', behavior: 'terminal' },
  { name: 'scoped-models', description: '配置 Ctrl+P 快捷切换的模型范围', source: 'builtin', behavior: 'terminal' },
  { name: 'login', description: '配置模型提供方登录凭据', source: 'builtin', behavior: 'terminal', argHint: '[provider]' },
  { name: 'logout', description: '移除模型提供方登录凭据', source: 'builtin', behavior: 'terminal', argHint: '[provider]' },
  { name: 'hotkeys', description: '查看当前快捷键绑定', source: 'builtin', behavior: 'terminal' },
  { name: 'quit', description: '退出当前 Pi 会话', source: 'builtin', behavior: 'control' },
];

const FAKE_BUILTINS: readonly SlashCommandItem[] = [
  { name: 'compact', description: '压缩当前对话上下文', source: 'builtin', behavior: 'control' },
  { name: 'clear', description: '清空当前对话历史', source: 'builtin', behavior: 'control' },
  { name: 'model', description: '切换当前模型', source: 'builtin', behavior: 'terminal', argHint: '[模型名]' },
  { name: 'plan', description: '进入规划模式', source: 'builtin', behavior: 'chat', argHint: '<任务说明>' },
  { name: 'help', description: '查看帮助', source: 'builtin', behavior: 'terminal' },
];

function builtinsFor(agent: AgentKind): readonly SlashCommandItem[] {
  switch (agent) {
    case 'claude': return CLAUDE_BUILTINS;
    case 'codex': return CODEX_BUILTINS;
    case 'agy': return AGY_BUILTINS;
    case 'pi': return PI_BUILTINS;
    case 'fake': return FAKE_BUILTINS;
    default: return [];
  }
}

function clipDesc(raw: string): string {
  const clean = raw.replace(/\s+/g, ' ').trim();
  const cps = [...clean];
  return cps.length > MAX_DESC_CHARS ? `${cps.slice(0, MAX_DESC_CHARS).join('')}…` : clean;
}

function unquoteYaml(val: string): string {
  const t = val.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1).trim();
  }
  return t;
}

function readHead(filePath: string): string {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(MAX_HEAD_BYTES);
    const n = fs.readSync(fd, buf, 0, MAX_HEAD_BYTES, 0);
    return buf.subarray(0, n).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export function parseMarkdownCommandMeta(content: string): { name?: string; description: string; argHint?: string } {
  let body = content;
  let name: string | undefined;
  let description = '';
  let argHint: string | undefined;

  const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (fm) {
    const lines = fm[1].split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const m = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(lines[i]);
      if (!m) continue;
      const key = m[1].toLowerCase();
      let val = m[2].trim();
      if ((val === '>' || val === '|' || val === '>-' || val === '|-') && i + 1 < lines.length) {
        const block: string[] = [];
        while (i + 1 < lines.length && /^[ \t]+\S/.test(lines[i + 1])) {
          block.push(lines[++i].trim());
        }
        val = block.join(' ');
      }
      val = unquoteYaml(val);
      if (!val) continue;
      if (key === 'name' && !name) name = val;
      else if (key === 'description' && !description) description = val;
      else if ((key === 'argument-hint' || key === 'arghint' || key === 'args') && !argHint) argHint = val;
    }
    body = content.slice(fm[0].length);
  }

  if (!description) {
    for (const line of body.split(/\r?\n/)) {
      const stripped = line.replace(/^#+\s*/, '').replace(/^[-*]\s+/, '').trim();
      if (!stripped || stripped.startsWith('```') || stripped.startsWith('<!--')) continue;
      description = stripped;
      break;
    }
  }

  return {
    ...(name ? { name } : {}),
    description: clipDesc(description || '自定义命令'),
    ...(argHint ? { argHint: clipDesc(argHint) } : {}),
  };
}

const VALID_CMD_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,63}$/;

function scanMarkdownCommandsDir(
  rootDir: string,
  source: SlashCommandSource,
  opts?: { prefix?: string; maxDepth?: number },
): SlashCommandItem[] {
  const out: SlashCommandItem[] = [];
  const maxDepth = opts?.maxDepth ?? MAX_SCAN_DEPTH;
  const prefix = opts?.prefix ?? '';

  const walk = (dir: string, relParts: string[], depth: number) => {
    if (depth > maxDepth || out.length >= MAX_ITEMS_PER_SOURCE) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (out.length >= MAX_ITEMS_PER_SOURCE) break;
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, [...relParts, entry.name], depth + 1);
      } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
        const stem = entry.name.replace(/\.md$/i, '');
        const rawName = prefix
          ? `${prefix}${[...relParts, stem].join(':')}`
          : [...relParts, stem].join(':');
        if (!VALID_CMD_NAME_RE.test(rawName)) continue;
        const meta = parseMarkdownCommandMeta(readHead(full));
        out.push({
          name: rawName,
          description: meta.description,
          source,
          behavior: 'chat',
          ...(meta.argHint ? { argHint: meta.argHint } : {}),
        });
      }
    }
  };

  walk(rootDir, [], 0);
  return out;
}

function scanSkillsDir(
  rootDir: string,
  source: SlashCommandSource,
  opts?: { prefix?: '/' | '$' },
): SlashCommandItem[] {
  const out: SlashCommandItem[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return out;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (out.length >= MAX_ITEMS_PER_SOURCE) break;
    if (entry.name.startsWith('.')) continue;
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const skillFile = path.join(rootDir, entry.name, 'SKILL.md');
    let stat: fs.Stats;
    try {
      stat = fs.statSync(skillFile);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    const meta = parseMarkdownCommandMeta(readHead(skillFile));
    const name = meta.name && VALID_CMD_NAME_RE.test(meta.name) ? meta.name : entry.name;
    if (!VALID_CMD_NAME_RE.test(name)) continue;
    out.push({
      name,
      description: meta.description,
      source,
      behavior: 'chat',
      isSkill: true,
      ...(opts?.prefix ? { prefix: opts.prefix } : {}),
      ...(meta.argHint ? { argHint: meta.argHint } : {}),
    });
  }
  return out;
}

interface CacheEntry {
  at: number;
  result: SlashCommandsResult;
}

const cache = new Map<string, CacheEntry>();

export function clearSlashCommandsCache(): void {
  cache.clear();
}

export function getSlashCommands(
  agent: AgentKind,
  projectPath?: string,
  opts?: { homeDir?: string; bypassCache?: boolean },
): SlashCommandsResult {
  const home = opts?.homeDir ?? os.homedir();
  const proj = projectPath?.trim() || '';
  const key = `${agent}\0${proj}\0${home}`;
  const now = Date.now();
  if (!opts?.bypassCache) {
    const hit = cache.get(key);
    if (hit && now - hit.at < CACHE_TTL_MS) return hit.result;
  }

  const byName = new Map<string, SlashCommandItem>();
  const addAll = (items: readonly SlashCommandItem[]) => {
    for (const item of items) {
      const k = item.name.toLowerCase();
      if (!byName.has(k)) byName.set(k, item);
    }
  };

  // Priority order: builtin first in display, or project > user > builtin for deduplication?
  // Deduplicate with project > user > builtin, then present builtin first (most frequent), followed by project, then user.
  const projectItems: SlashCommandItem[] = [];
  const userItems: SlashCommandItem[] = [];

  if (agent === 'claude') {
    if (proj) {
      projectItems.push(...scanMarkdownCommandsDir(path.join(proj, '.claude', 'commands'), 'project'));
      projectItems.push(...scanSkillsDir(path.join(proj, '.claude', 'skills'), 'project'));
      projectItems.push(...scanSkillsDir(path.join(proj, '.agents', 'skills'), 'project'));
      projectItems.push(...scanSkillsDir(path.join(proj, '.agent', 'skills'), 'project'));
    }
    userItems.push(...scanMarkdownCommandsDir(path.join(home, '.claude', 'commands'), 'user'));
    userItems.push(...scanSkillsDir(path.join(home, '.claude', 'skills'), 'user'));
    userItems.push(...scanSkillsDir(path.join(home, '.agents', 'skills'), 'user'));
  } else if (agent === 'codex') {
    if (proj) {
      projectItems.push(...scanSkillsDir(path.join(proj, '.codex', 'skills'), 'project', { prefix: '$' }));
      projectItems.push(...scanSkillsDir(path.join(proj, '.agents', 'skills'), 'project', { prefix: '$' }));
      projectItems.push(...scanSkillsDir(path.join(proj, '.agent', 'skills'), 'project', { prefix: '$' }));
    }
    userItems.push(...scanMarkdownCommandsDir(path.join(home, '.codex', 'prompts'), 'user', { prefix: 'prompts:', maxDepth: 1 }));
    userItems.push(...scanSkillsDir(path.join(home, '.codex', 'skills'), 'user', { prefix: '$' }));
    userItems.push(...scanSkillsDir(path.join(home, '.agents', 'skills'), 'user', { prefix: '$' }));
  } else if (agent === 'agy') {
    if (proj) {
      projectItems.push(...scanSkillsDir(path.join(proj, '.gemini', 'skills'), 'project'));
      projectItems.push(...scanSkillsDir(path.join(proj, '.agents', 'skills'), 'project'));
      projectItems.push(...scanSkillsDir(path.join(proj, '.agent', 'skills'), 'project'));
    }
    userItems.push(...scanSkillsDir(path.join(home, '.gemini', 'skills'), 'user'));
    userItems.push(...scanSkillsDir(path.join(home, '.agents', 'skills'), 'user'));
    userItems.push(...scanSkillsDir(path.join(home, '.gemini', 'antigravity-cli', 'builtin', 'skills'), 'user'));
  } else if (agent === 'pi') {
    const piDir = process.env.PI_CODING_AGENT_DIR || path.join(home, '.pi', 'agent');
    if (proj) {
      projectItems.push(...scanMarkdownCommandsDir(path.join(proj, '.pi', 'prompts'), 'project'));
      projectItems.push(...scanSkillsDir(path.join(proj, '.pi', 'skills'), 'project'));
      projectItems.push(...scanSkillsDir(path.join(proj, '.agents', 'skills'), 'project'));
      projectItems.push(...scanSkillsDir(path.join(proj, '.agent', 'skills'), 'project'));
    }
    userItems.push(...scanMarkdownCommandsDir(path.join(piDir, 'prompts'), 'user'));
    userItems.push(...scanSkillsDir(path.join(piDir, 'skills'), 'user'));
    userItems.push(...scanSkillsDir(path.join(home, '.agents', 'skills'), 'user'));
  } else if (agent === 'fake') {
    if (proj) {
      projectItems.push(...scanSkillsDir(path.join(proj, '.agents', 'skills'), 'project'));
      projectItems.push(...scanSkillsDir(path.join(proj, '.agent', 'skills'), 'project'));
    }
    userItems.push(...scanSkillsDir(path.join(home, '.agents', 'skills'), 'user'));
  }

  // Register builtins first so built-in ordering stays intuitive, while allowing project/user commands
  // with distinct names to follow cleanly. If a project/user item shares a builtin name, keep the builtin
  // behavior metadata unless it's a custom command not in builtins.
  addAll(builtinsFor(agent));
  addAll(projectItems);
  addAll(userItems);

  const result: SlashCommandsResult = {
    agent,
    commands: [...byName.values()],
  };
  if (!opts?.bypassCache) {
    cache.set(key, { at: now, result });
    if (cache.size > 32) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
  }
  return result;
}
