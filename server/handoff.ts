import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import type { AgentKind, Card, SessionInfo, Task } from '../shared/protocol.ts';
import { agentLabel, isDeepAgent } from '../shared/protocol.ts';
import { availableAgents, buildGenerator } from './agents.ts';
import { ENV_STRIP } from './sessions.ts';
import { excerpt } from './transcript.ts';
import type { Turn } from './transcript.ts';

export interface HandoffInput {
  task: Task; from: AgentKind; to: AgentKind;
  cards: Card[]; // the task's cards, oldest first
  turns: Turn[]; // readTranscript result, may be empty
  transcriptPath?: string;
  note?: string; // what the user added
  limit?: SessionInfo['limit'];
}

// agy only takes the prompt as a command-line argument and Windows allows about 32K there.
const PROMPT_MAX = 20_000;
const SECTIONS = ['目标', '已完成', '正在做的', '关键决策', '踩过的坑', '下一步', '必须先读的文件', '验收方法'];

const cap = (s: string, n: number) => (s.length > n ? s.slice(0, n) + '…（已截断）' : s);
const latest = (cards: Card[], kind: Card['kind']) => cards.filter(c => c.kind === kind).at(-1);

export function generatorPrompt(i: HandoffInput): string {
  const result = latest(i.cards, 'result');
  const prevHandoff = latest(i.cards, 'handoff');
  // Newest first, so the older ones are the first to be dropped when the room runs out.
  const feedback: string[] = [];
  let room = 4000;
  for (const c of i.cards.filter(c => c.kind === 'feedback' || c.kind === 'forward').reverse()) {
    const s = cap(c.body.trim(), 2000);
    if (s.length > room) break;
    room -= s.length;
    feedback.unshift(`### ${c.kind === 'feedback' ? '用户的反馈' : '转发来的内容'}\n${s}`);
  }
  const head = [
    '你要为一个编程任务写一份交接卡片，接手的是另一个 agent。只输出交接卡片正文（Markdown），不要使用任何工具，不要寒暄。',
    `卡片小节固定为：${SECTIONS.map(s => `\`## ${s}\``).join('、')}。没有信息的小节写「（记录里没有）」，不要编造。`,
    '',
    `# 任务：${i.task.title}`,
    `原来由 ${agentLabel(i.from)} 做，现在交给 ${agentLabel(i.to)}。${i.limit ? '原因：额度用完。' : ''}`,
    '',
    '## 任务需求',
    cap(i.task.prompt.trim(), 2000) || '（创建任务时没有写需求）',
    '',
    '## 最近一次结果',
    result ? cap(result.body.trim(), 3000) : '（没有）',
    ...(feedback.length ? ['', '## 反馈和转发', ...feedback] : []),
    ...(prevHandoff ? ['', '## 上一张交接卡片', cap(prevHandoff.body.trim(), 2500)] : []),
    ...(i.note?.trim() ? ['', '## 用户补充', cap(i.note.trim(), 1500)] : []),
    '',
    '## 对话记录摘录',
    '',
  ].join('\n');
  const tail = '\n\n现在输出交接卡片。';
  // The excerpt may overshoot its budget by a couple of long turns, so keep a margin and cut hard at the end.
  const room2 = Math.max(0, PROMPT_MAX - head.length - tail.length);
  const body = cap(excerpt(i.turns, Math.max(0, room2 - 4000)) || '（没有读到对话记录）', room2);
  return head + body + tail;
}

export function fallbackCard(i: HandoffInput): string {
  const result = latest(i.cards, 'result');
  const feedback = i.cards.filter(c => c.kind === 'feedback').slice(-3);
  return [
    '（自动整理失败，下面是按记录摘录的原始材料，没有经过总结。）',
    '',
    '## 任务需求',
    i.task.prompt.trim() || '（创建任务时没有写需求）',
    '',
    '## 最近的结果',
    result ? cap(result.body.trim(), 6000) : '（没有）',
    ...(feedback.length ? ['', '## 用户的反馈', ...feedback.map(c => cap(c.body.trim(), 2000))] : []),
    '',
    '## 对话摘录',
    excerpt(i.turns, 12_000) || '（没有读到对话记录）',
  ].join('\n');
}

export function handoffPrompt(task: Pick<Task, 'title'>, card: string, o: { from: AgentKind; transcriptPath?: string; note?: string; limit?: boolean }): string {
  return [
    `继续任务「${task.title}」。之前由 ${agentLabel(o.from)} 做，${o.limit ? '它的额度用完了' : '用户决定换人'}，现在交给你。`,
    '',
    '## 交接卡片',
    card.trim(),
    ...(o.note?.trim() ? ['', '## 用户的补充', o.note.trim()] : []),
    ...(o.transcriptPath ? ['', '## 原始记录', `${agentLabel(o.from)} 的完整对话记录在 ${o.transcriptPath}。卡片没写清的地方可以去查，不要整份读进来。`] : []),
    '',
    '先用几句话确认你理解的当前状态和下一步，然后继续做。',
  ].join('\n');
}

// Runs the agent headless once on the prompt and returns its trimmed output. Null on any failure (logged with `what`); never throws.
export async function runHeadless(agent: AgentKind, prompt: string, o: { cwd: string; stateDir: string; timeoutMs?: number; what: string }): Promise<string | null> {
  const outFile = path.join(o.stateDir, 'handoff', `${crypto.randomUUID()}.md`);
  const launch = buildGenerator(agent, prompt, outFile);
  if (!launch) return null;
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !ENV_STRIP.test(k)));
  try {
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = spawn(launch.file, launch.args, { cwd: o.cwd, env, windowsHide: true, stdio: [launch.stdin === null ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      let done = false;
      const finish = (fn: () => void) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        fn();
      };
      const timer = setTimeout(() => {
        child.kill();
        finish(() => reject(new Error('超时')));
      }, o.timeoutMs ?? 120_000);
      child.stdout!.setEncoding('utf8').on('data', d => (out += d));
      child.stderr!.setEncoding('utf8').on('data', d => (err += d));
      child.on('error', e => finish(() => reject(e)));
      child.on('close', code => finish(() => (code === 0 ? resolve(out) : reject(new Error(`退出码 ${code}：${err.trim().slice(-300)}`)))));
      if (launch.stdin !== null) {
        child.stdin!.on('error', () => {});
        child.stdin!.end(launch.stdin);
      }
    });
    const text = (launch.outFile ? fs.readFileSync(launch.outFile, 'utf8') : stdout).trim();
    if (!text) throw new Error('输出为空');
    return text;
  } catch (e) {
    console.warn(`[handoff] ${agent} ${o.what}失败：${(e as Error).message}`);
    return null;
  } finally {
    if (launch.outFile) fs.rmSync(launch.outFile, { force: true });
  }
}

export interface RelayChildSnapshot {
  title: string;
  agent: AgentKind;
  round: number;
  state: string;
  replyFile?: string;
  preview?: string;
}

export interface DeterministicCheckpointInput {
  task: Task;
  cwd: string;
  cards: Card[];
  turns: Turn[];
  transcriptPath?: string;
  children?: RelayChildSnapshot[];
  note?: string;
  pendingInputs?: string[];
}

function safeGitSummary(cwd: string): { status: string; diffStat: string } {
  const opts = { cwd, encoding: 'utf8' as const, timeout: 3_000, windowsHide: true, maxBuffer: 256 * 1024, stdio: ['ignore', 'pipe', 'ignore'] as ['ignore', 'pipe', 'ignore'] };
  let status = '';
  let diffStat = '';
  try { status = execFileSync('git', ['status', '--short'], opts).trim(); } catch { /* not a git repo or timeout */ }
  try { diffStat = execFileSync('git', ['diff', '--stat', '--no-color'], opts).trim(); } catch { /* ignore */ }
  const clipLines = (s: string, maxLines: number) => {
    const arr = s.split(/\r?\n/).filter(Boolean);
    return arr.length > maxLines ? [...arr.slice(0, maxLines), `…（共 ${arr.length} 行，其余略）`].join('\n') : arr.join('\n');
  };
  return { status: clipLines(status, 35), diffStat: clipLines(diffStat, 25) };
}

// Deterministic, zero-quota phase checkpoint card (~2K-4K tokens) built from hard facts:
// task goal, live git status/diff --stat, saved milestone checkpoints, delegated child archives,
// latest result/feedback cards, and a compact tail excerpt + original transcript pointer.
export function buildDeterministicCheckpointCard(i: DeterministicCheckpointInput): string {
  const git = safeGitSummary(i.cwd);
  const checkpoints = i.cards.filter(c => c.kind === 'handoff' && c.meta?.checkpoint).slice(-3);
  const prevRelay = i.cards.filter(c => c.kind === 'handoff' && !c.meta?.checkpoint).at(-1);
  const lastResult = i.cards.filter(c => c.kind === 'result').at(-1);
  const recentFeedback = i.cards.filter(c => c.kind === 'feedback' || c.kind === 'forward').slice(-3);

  const sections: string[] = [
    `# 阶段接力检查点：${i.task.title}`,
    '',
    '## 原始任务目标',
    cap(i.task.prompt.trim(), 1800) || '（创建任务时未填写初始需求）',
  ];

  if (checkpoints.length > 0) {
    sections.push('', '## 已记录里程碑检查点');
    for (const cp of checkpoints) {
      sections.push(`- ${cap(cp.body.trim(), 1000)}`);
    }
  } else if (prevRelay) {
    sections.push('', '## 上一次阶段交接摘要', cap(prevRelay.body.trim(), 1200));
  }

  if (git.status || git.diffStat) {
    sections.push('', '## 当前工作区真实变更（Git 事实）');
    if (git.status) sections.push('```text\n' + git.status + '\n```');
    if (git.diffStat) sections.push('```text\n' + git.diffStat + '\n```');
  }

  if (i.children && i.children.length > 0) {
    sections.push('', '## 关联委派子任务索引');
    for (const ch of i.children.slice(-10)) {
      const filePart = ch.replyFile ? ` · 完整归档：\`${ch.replyFile}\`` : '';
      const prevPart = ch.preview ? ` — ${cap(ch.preview, 120)}` : '';
      sections.push(`- [${ch.agent} · 第 ${ch.round} 轮 · ${ch.state}] ${ch.title}${filePart}${prevPart}`);
    }
  }

  if (lastResult) {
    sections.push('', '## 最近一次阶段输出', cap(lastResult.body.trim(), 2200));
  }

  if (recentFeedback.length > 0) {
    sections.push('', '## 最近反馈与自动回传');
    for (const fb of recentFeedback) {
      const tag = fb.kind === 'forward' ? '回传/转发' : '用户反馈';
      sections.push(`### ${tag}\n${cap(fb.body.trim(), 900)}`);
    }
  }

  const tailExcerpt = excerpt(i.turns, 2400);
  if (tailExcerpt) {
    sections.push('', '## 最近对话摘录', tailExcerpt);
  }

  if (i.pendingInputs && i.pendingInputs.length > 0) {
    sections.push('', '## 接力前尚未送达的排队消息（请一并处理）');
    i.pendingInputs.forEach((txt, idx) => sections.push(`${idx + 1}. ${cap(txt.trim(), 800)}`));
  }

  if (i.note?.trim()) {
    sections.push('', '## 本次接力补充说明', cap(i.note.trim(), 1200));
  }

  return cap(sections.join('\n'), 12_000);
}

export function relayPrompt(task: Pick<Task, 'title'>, card: string, o: { transcriptPath?: string }): string {
  return [
    `继续推进任务「${task.title}」。这是同 CLI 无损阶段接力开启的全新轻量会话，用以清理高水位长尾上下文。`,
    '',
    card.trim(),
    ...(o.transcriptPath
      ? ['', '## 原始完整轨迹指针', `上一阶段完整记录位于 \`${o.transcriptPath}\`。仅在缺少具体细节时按需局部检索，切勿整份读入。`]
      : []),
    '',
    '请先简短确认当前进度与下一步计划，然后直接继续推进（若有排队消息或补充说明请优先处理）。',
  ].join('\n');
}

// Runs the target agent headless to write the card (when switching to agy or a generic CLI, borrows claude/codex if enabled, else falls back to excerpt).
// Null on any failure (logged); never throws.
export function generateCard(agent: AgentKind, prompt: string, o: { cwd: string; stateDir: string; timeoutMs?: number; available?: AgentKind[] }): Promise<string | null> {
  const pool = o.available ?? availableAgents();
  const runner = (agent === 'agy' || !isDeepAgent(agent))
    ? pool.find((a): a is 'claude' | 'codex' | 'fake' => a === 'claude' || a === 'codex' || a === 'fake')
    : agent;
  if (!runner) return Promise.resolve(null);
  return runHeadless(runner, prompt, { ...o, what: '生成交接卡片' });
}
