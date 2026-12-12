#!/usr/bin/env node
// Zero-dependency CLI injected into Shoal workbench PTYs via <stateDir>/bin.
// Subcommands: `shoal peers`, `shoal quota`, `shoal send <target> ...`, `shoal ask <target> ...`,
// `shoal delegate <agent> ...`, `shoal status`, `shoal rework / done / cancel <id>`.
import fs from 'node:fs';
import process from 'node:process';

const USAGE = [
  'Shoal 跨 CLI 同项目协作命令：',
  '  shoal peers [--json]',
  '  shoal quota [--json]                       查看各 CLI 与 agy 分池（Gemini / 3p）订阅额度与过期状态',
  '  shoal audit [--days 7|all] [--json]        查看当前项目上下文异常增量审计（成本加权与去重）',
  '  shoal checkpoint [-m "里程碑摘要"] [--file <path>] [--stdin]  记录阶段检查点，供同 CLI 无损接力复用',
  '  shoal send <target> [-m "短说明"] [--file <path>] [--stdin] [--new]',
  '  shoal ask  <target> [-m "短说明"] [--file <path>] [--stdin] [--new]',
  '',
  '委派（把一件事派给另一个模型家族的新任务，每轮结果自动送回当前会话）：',
  '  shoal delegate <claude|codex|agy|pi> [--review|--plan] [--model <slug>] [--effort <low|medium|high|xhigh|max>] [--title "标题"] [-m "一行说明"] [--file <path>] [--stdin]',
  '      --review 派只读评审者（回 PASS/FAIL）；--plan 派只读方案顾问；--model / --effort 四端均支持（不传则沿用各 CLI 默认配置）',
  '  shoal status [--json]                      查看已委派的任务和状态',
  '  shoal rework <句柄|#序号|标题片段> [-m "意见"] [--file <path>] [--stdin]   打回返工/复核',
  '  shoal done   <句柄|#序号|标题片段>          验收通过并关闭',
  '  shoal cancel <句柄|#序号|标题片段>          放弃并关闭',
  '',
  '提示：<target> 支持 #序号（如 #2）、taskId 前缀、任务标题或 agent 名（claude/codex/agy/pi）。',
  '在 PowerShell 中请勿给目标加未加引号的 @ 前缀；多行正文请使用 --file 或 --stdin。',
  '委派后不要等待或轮询：结果（或限流/失败通知）会自动送回当前会话。',
].join('\n');

// Mirrors DELEGATION_LABEL in shared/protocol.ts (this script has no imports from the repo).
const DELEGATION_LABEL = {
  working: '执行中', rework: '返工中', needs_you: '等你处理', review: '待验收', failed: '已中断', accepted: '已通过', canceled: '已取消',
};
const stateLabel = state => DELEGATION_LABEL[state] ?? state;
// Mirrors DELEGATION_MODE_LABEL in shared/protocol.ts.
const MODE_LABEL = { review: '评审', plan: '方案' };

function fail(msg, code = 1) {
  process.stderr.write(`[shoal] ${msg}\n`);
  process.exit(code);
}

const args = process.argv.slice(2);
const cmd = (args[0] ?? 'help').toLowerCase();

if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
  process.stdout.write(`${USAGE}\n`);
  process.exit(0);
}

function parseValidPort(raw) {
  const s = typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : '';
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? s : null;
}

function resolvePeerAuth() {
  const envPort = parseValidPort(process.env.WORKBENCH_PORT);
  const envToken = (process.env.WORKBENCH_PEER_TOKEN ?? '').trim();
  if (envPort && envToken) {
    return { port: envPort, token: envToken };
  }

  const authFile = (process.env.WORKBENCH_PEER_AUTH_FILE ?? '').trim();
  if (authFile) {
    let raw;
    try {
      raw = fs.readFileSync(authFile, 'utf8');
    } catch (err) {
      const code = err?.code;
      if (code === 'ENOENT') {
        fail('Shoal 会话协作凭据已失效或已清理（当前会话可能已退出、重启或已被关闭）。若仍在 Shoal 工作台内，请续接或新建会话。', 2);
      }
      if (code === 'EACCES' || code === 'EPERM') {
        fail('无权读取 Shoal 会话协作凭据文件（可能受当前沙箱或文件权限限制）。请检查会话权限设置或在 Shoal 中重开会话。', 2);
      }
      fail(`无法读取 Shoal 会话协作凭据文件${code ? ` (${code})` : ''}，请在 Shoal 中续接或新建会话。`, 2);
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      fail('Shoal 会话协作凭据文件格式无效或已损坏，请在 Shoal 中续接或新建会话。', 2);
    }
    const filePort = parseValidPort(parsed?.port);
    const fileToken = typeof parsed?.token === 'string' ? parsed.token.trim() : '';
    if (!filePort || !/^[0-9a-f]{64}$/i.test(fileToken)) {
      fail('Shoal 会话协作凭据文件缺少有效的端口或令牌，请在 Shoal 中续接或新建会话。', 2);
    }
    return { port: filePort, token: fileToken };
  }

  const hasPartialWorkbench = Boolean(
    (process.env.WORKBENCH_PORT ?? '').trim()
    || (process.env.WORKBENCH_SESSION_ID ?? '').trim()
    || (process.env.WORKBENCH_HOOK_TOKEN ?? '').trim(),
  );
  if (hasPartialWorkbench) {
    fail(
      '检测到 Shoal 会话环境，但缺少协作令牌（WORKBENCH_PEER_TOKEN / WORKBENCH_PEER_AUTH_FILE）：'
      + '当前会话可能未授权同伴协作（例如群聊大厅成员），或被 CLI 环境策略过滤了含 TOKEN 的环境变量。'
      + '请确认当前会话类型，或检查 CLI 的环境变量策略配置。',
      2,
    );
  }

  const inCodex = Boolean(
    process.env.CODEX_THREAD_ID
    || process.env.CODEX_SESSION_ID
    || process.env.CODEX_VERSION
    || process.env.CODEX_CLI,
  );
  if (inCodex) {
    fail(
      '未获取到 Shoal 会话协作凭据（缺少 WORKBENCH_PORT / WORKBENCH_PEER_TOKEN / WORKBENCH_PEER_AUTH_FILE）。'
      + '当前命令运行在 Codex 终端内：若该 Codex 是在 Shoal 外部独立启动的，则无法使用 Shoal 协作命令；'
      + '若确实在 Shoal 工作台内运行，可能是环境变量被 Codex 的 shell_environment_policy 策略拦截（例如 inherit = "none"、exclude 或未放行 WORKBENCH_PEER_AUTH_FILE 的 include_only 规则），'
      + '或该会话在升级前启动。请检查 ~/.codex/config.toml 或在 Shoal 中续接/新建会话。',
      2,
    );
  }

  fail(
    '未获取到 Shoal 会话协作凭据（缺少 WORKBENCH_PORT / WORKBENCH_PEER_TOKEN）。'
    + '若当前终端运行在 Shoal 外部，请在 Shoal 工作台内执行协作命令；'
    + '若已在 Shoal 内运行，可能是 CLI 或子 Shell 环境策略过滤了 WORKBENCH_* 环境变量，请检查环境策略或重启会话。',
    2,
  );
}

const { port, token } = resolvePeerAuth();

const baseUrl = `http://127.0.0.1:${port}`;
const contextHeaders = {};
const envSessionId = (process.env.WORKBENCH_SESSION_ID ?? '').trim();
if (envSessionId) contextHeaders['x-shoal-session-id'] = envSessionId;
const authHeader = { authorization: `Bearer ${token}`, ...contextHeaders };

async function callJson(method, urlPath, body) {
  let res;
  let text;
  try {
    res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: body !== undefined
        ? { ...authHeader, 'content-type': 'application/json' }
        : authHeader,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    text = await res.text();
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      fail(`连接 Shoal 本地服务超时（${baseUrl}）。请确认 Shoal 工作台未无响应后重试。`, 1);
    }
    const causeCode = err?.cause?.code || err?.code || '';
    fail(
      `无法连接到 Shoal 本地服务（${baseUrl}${causeCode ? `, ${causeCode}` : ''}）。`
      + 'Shoal 服务可能已退出、正在重启或端口已变更；请确认 Shoal 正在运行并在工作台中重连或新建会话。',
      1,
    );
  }
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* ignore */ }
  if (!res.ok) {
    if (res.status === 401) {
      fail(
        `Shoal 会话鉴权失败（${json?.error ?? 'HTTP 401'}）：当前会话可能已退出、重启或凭据已过期，请在 Shoal 中续接或新建会话。`,
        3,
      );
    }
    fail(json?.error ?? `请求失败 (HTTP ${res.status})`, res.status === 403 ? 3 : 1);
  }
  return json;
}

if (cmd === 'peers') {
  const asJson = args.includes('--json');
  const data = await callJson('GET', '/api/peer/peers');
  if (asJson) {
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    process.exit(0);
  }
  process.stdout.write(`项目「${data.projectName}」同行任务（索引文件: ${data.peersFile}）：\n`);
  for (const t of data.tasks) {
    const mark = t.isSelf ? ' [当前]' : '';
    const reply = t.latestReplyFile ? ` -> ${t.latestReplyFile}` : '';
    const deleg = t.delegation ? ` [委派 · ${stateLabel(t.delegation.state)} · 第 ${t.delegation.round} 轮]` : '';
    process.stdout.write(`  #${t.index} [${t.agent}] ${t.title} (${t.status}/${t.phase})${deleg}${mark}${reply}\n`);
  }
  process.exit(0);
}

if (cmd === 'quota') {
  const data = await callJson('GET', '/api/peer/quota');
  if (args.includes('--json')) {
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    process.exit(0);
  }
  const fmtTime = (ms) => (typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toLocaleString('zh-CN', { hour12: false }) : '未知');
  const entries = Object.entries(data.agents ?? {});
  if (!entries.length) {
    process.stdout.write('当前暂无已采集的订阅额度数据。\n');
  } else {
    process.stdout.write(`订阅额度快照（观测时间 ${fmtTime(data.now)}）：\n`);
    for (const [agent, info] of entries) {
      const stale = info.stale ? ' [样本偏旧]' : '';
      process.stdout.write(`  [${agent}] 采样 ${fmtTime(info.at)}${stale}${info.plan ? ` (${info.plan})` : ''}:\n`);
      for (const w of info.windows ?? []) {
        const pool = w.poolLabel ? `${w.poolLabel} ` : w.pool ? `${w.pool} ` : '';
        const exp = w.expired ? ' [已过重置点]' : '';
        process.stdout.write(`    - ${pool}${w.label}: 已用 ${w.usedPercent}% (剩余 ${w.remainingPercent}%, 重置 ${fmtTime(w.resetsAt)})${exp}\n`);
      }
    }
  }
  if (data.agyClaude) {
    process.stdout.write(`agy-Claude (3p 池) 建议：${data.agyClaude.recommended} — ${data.agyClaude.reason}\n`);
  }
  process.exit(0);
}

if (cmd === 'status') {
  const data = await callJson('GET', '/api/peer/delegations');
  if (args.includes('--json')) {
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    process.exit(0);
  }
  if (data.parent) process.stdout.write(`当前任务是主任务「${data.parent.title}」委派的子任务，不能再向下委派。\n`);
  if (!data.tasks.length) {
    process.stdout.write('当前会话还没有委派任务（用 shoal delegate <claude|codex|agy> 派发）。\n');
    process.exit(0);
  }
  process.stdout.write(`项目「${data.projectName}」中由当前会话委派的任务：\n`);
  for (const t of data.tasks) {
    const reply = t.latestReplyFile ? ` -> ${t.latestReplyFile}` : '';
    const modelTag = t.actualModel && t.model && t.actualModel !== t.model
      ? ` · ${t.model} -> ${t.actualModel}`
      : (t.actualModel || t.model) ? ` · ${t.actualModel || t.model}` : '';
    process.stdout.write(`  ${t.handle} [${t.agent}${modelTag}${t.mode ? ` · ${MODE_LABEL[t.mode] ?? t.mode}` : ''}] ${t.title} · ${stateLabel(t.state)} · 第 ${t.round} 轮 · ${t.brief}${reply}\n`);
  }
  process.exit(0);
}

if (cmd === 'audit') {
  let days = '7';
  let asJson = false;
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a === '--json') asJson = true;
    else if (a === '--days') {
      if (i + 1 >= args.length) fail('--days 缺少参数值（如 7、30 或 all）', 2);
      days = args[++i];
    } else {
      fail(`未知参数：${a}`, 2);
    }
  }
  const data = await callJson('GET', `/api/peer/audit?days=${encodeURIComponent(days)}`);
  if (asJson) {
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    process.exit(0);
  }
  const fmtTok = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}K` : String(Math.round(n)));
  const rangeStr = data.days ? `近 ${data.days} 天` : '全部时段';
  process.stdout.write(`项目「${data.projectName ?? '当前项目'}」上下文异常审计（${rangeStr} · 检测器 v${data.detectorVersion}）：\n`);
  process.stdout.write(`  覆盖：${data.analyzedTasks}/${data.totalTasks} 任务（${data.totalRequests} 请求，总计 ${fmtTok(data.totalTokens)}，加权等效 ${fmtTok(data.totalBreakdown.weightedTokens)}，去重异常加权 ${fmtTok(data.deduplicatedAnomalyImpact.weightedTokens)}）\n`);
  if (data.cliCoverage?.length) {
    process.stdout.write('  分 CLI 覆盖：\n');
    for (const c of data.cliCoverage) {
      process.stdout.write(`    - ${c.agent}: ${c.analyzedTasks}/${c.tasks} 任务 (${c.coveragePct}%) · 总计 ${fmtTok(c.totalTokens)} · 未缓存+写 ${fmtTok(c.breakdown.uncachedInput + c.breakdown.cacheWrite)} · 缺文件 ${c.missingFiles}\n`);
    }
  }
  if (!data.anomalyGroups?.length) {
    process.stdout.write('  未发现明显上下文异常。\n');
  } else {
    process.stdout.write('  Top 异常分组（按加权成本降序）：\n');
    for (const g of data.anomalyGroups.slice(0, 8)) {
      process.stdout.write(`    - [${g.severity.toUpperCase()}] ${g.signature} (${g.affectedTasks} 任务 / ${g.occurrences} 次 / ${g.per100Requests} 次每百请求) · 加权 ${fmtTok(g.impactBreakdown.weightedTokens)} · 未缓存+写 ${fmtTok(g.impactBreakdown.uncachedInput + g.impactBreakdown.cacheWrite)}\n`);
    }
  }
  if (data.topOversizedTools?.length) {
    process.stdout.write('  Top 超大载荷工具：' + data.topOversizedTools.slice(0, 5).map(t => `${t.name}(${t.calls}次/原始${fmtTok(t.rawTokens)})`).join('、') + '\n');
  }
  if (data.topErrorTools?.length) {
    process.stdout.write('  Top 报错工具：' + data.topErrorTools.slice(0, 5).map(t => `${t.name}(${t.errors}次)`).join('、') + '\n');
  }
  process.exit(0);
}

if (cmd === 'checkpoint') {
  let cpNote = '';
  let cpFile = '';
  let cpStdin = false;
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a === '-m' || a === '--message' || a === '--note') {
      if (i + 1 >= args.length) fail(`${a} 缺少参数值`, 2);
      cpNote = cpNote ? `${cpNote}\n${args[++i]}` : args[++i];
    } else if (a === '--file' || a === '-f') {
      if (i + 1 >= args.length) fail(`${a} 缺少文件路径`, 2);
      cpFile = args[++i];
    } else if (a === '--stdin') {
      cpStdin = true;
    } else if (a.startsWith('-')) {
      fail(`未知参数：${a}`, 2);
    } else {
      cpNote = cpNote ? `${cpNote} ${a}` : a;
    }
  }
  let extra = '';
  if (cpFile) {
    try { extra = fs.readFileSync(cpFile, 'utf8').trim(); } catch (e) { fail(`读取检查点文件失败：${e?.message ?? e}`, 1); }
  }
  if (cpStdin) {
    process.stdin.setEncoding('utf8');
    let s = '';
    for await (const chunk of process.stdin) s += chunk;
    extra = [extra, s.trim()].filter(Boolean).join('\n\n');
  }
  const bodyNote = [cpNote.trim(), extra].filter(Boolean).join('\n\n');
  if (!bodyNote) fail('用法：shoal checkpoint -m "阶段成果与下一步" [--file <path>] [--stdin]', 2);
  const r = await callJson('POST', '/api/peer/checkpoint', { note: bodyNote });
  process.stdout.write(`已保存阶段检查点 (${r.card.id.slice(0, 8)})。下次在 Shoal 中点击「阶段接力」时会自动带入本检查点与最新 Git 事实。\n`);
  process.exit(0);
}

if (!['send', 'ask', 'delegate', 'rework', 'done', 'cancel'].includes(cmd)) {
  fail(`未知子命令：${cmd}\n\n${USAGE}`, 2);
}

let target = '';
let note = '';
let title = '';
let model = '';
let effort = '';
let filePath = '';
let useStdin = false;
let createIfAgent = false;
let review = false;
let plan = false;
const positionals = [];

for (let i = 1; i < args.length; i++) {
  const a = args[i];
  if (a === '--title') {
    if (i + 1 >= args.length) fail(`${a} 缺少参数值`, 2);
    title = args[++i];
  } else if (a === '--model') {
    if (i + 1 >= args.length) fail(`${a} 缺少模型 slug`, 2);
    model = args[++i];
  } else if (a === '--effort') {
    if (i + 1 >= args.length) fail(`${a} 缺少推理档位（low/medium/high/xhigh/max）`, 2);
    effort = args[++i];
  } else if (a === '-m' || a === '--message' || a === '--note') {
    if (i + 1 >= args.length) fail(`${a} 缺少参数值`, 2);
    note = note ? `${note}\n${args[++i]}` : args[++i];
  } else if (a === '--file' || a === '-f') {
    if (i + 1 >= args.length) fail(`${a} 缺少文件路径`, 2);
    filePath = args[++i];
  } else if (a === '--stdin') {
    useStdin = true;
  } else if (a === '--review') {
    review = true;
  } else if (a === '--plan') {
    plan = true;
  } else if (a === '--new') {
    createIfAgent = true;
  } else if (a.startsWith('-')) {
    fail(`未知参数：${a}`, 2);
  } else {
    positionals.push(a);
  }
}

if (review && plan) fail('--review 和 --plan 只能选一个', 2);
if (model && cmd !== 'delegate') fail('--model 仅可用于 shoal delegate', 2);
if (effort && cmd !== 'delegate') fail('--effort 仅可用于 shoal delegate', 2);
target = (positionals[0] ?? '').replace(/^@+/, '');
if (!target) {
  fail(cmd === 'delegate'
    ? '用法：shoal delegate <claude|codex|agy> [--review|--plan] [--model <slug>] [--effort <low|medium|high|xhigh|max>] [--title "标题"] [-m "说明"] [--file <path>] [--stdin]'
    : `用法：shoal ${cmd} <${cmd === 'send' || cmd === 'ask' ? 'target' : '句柄|#序号|标题片段'}>${cmd === 'done' || cmd === 'cancel' ? '' : ' [-m "内容"] [--file <path>] [--stdin]'}`, 2);
}
if (cmd === 'done' || cmd === 'cancel') {
  const r = await callJson('POST', `/api/peer/${cmd}`, { target });
  const t = r.task;
  process.stdout.write(`委派任务「${t.title}」(${t.handle}, ${t.agent}) 状态：${stateLabel(t.state)}，已关闭。\n`);
  process.exit(0);
}
if (positionals.length > 1 && !note) {
  note = positionals.slice(1).join(' ');
}

let stdinText = '';
if (useStdin) {
  try {
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) stdinText += chunk;
  } catch (e) {
    fail(`读取 stdin 失败：${e?.message ?? e}`, 1);
  }
}

if (cmd === 'delegate') {
  const r = await callJson('POST', '/api/peer/delegate', {
    agent: target,
    ...(title ? { title } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { reasoningEffort: effort } : {}),
    ...(note ? { note } : {}),
    ...(filePath ? { filePath } : {}),
    ...(stdinText ? { stdinText } : {}),
    ...(review ? { review: true } : {}),
    ...(plan ? { plan: true } : {}),
  });
  const t = r.task;
  const specParts = [t.model, t.reasoningEffort ? `effort=${t.reasoningEffort}` : ''].filter(Boolean);
  const modelNote = specParts.length ? ` (${specParts.join(', ')})` : '';
  process.stdout.write(
    `${review ? '已派出只读评审' : plan ? '已派出只读方案顾问' : '已派发'}给 ${t.agent}${modelNote}：「${t.title}」(句柄 ${t.handle})。它每完成一轮，结果（或限流/失败通知）会自动送回当前会话。不要等待或轮询：继续处理其他工作，没有其他工作就结束本轮。`
    + (review
      ? `裁决完用 \`shoal done ${t.handle}\` 关闭；改完需要它复核用 \`shoal rework ${t.handle} --stdin\`。\n`
      : plan
        ? `和你的方案合并后用 \`shoal done ${t.handle}\` 关闭；需要追问用 \`shoal rework ${t.handle} --stdin\`。\n`
        : `验收后用 \`shoal done ${t.handle}\` 关闭，或 \`shoal rework ${t.handle} --stdin\` 打回。\n`),
  );
  process.exit(0);
}

if (cmd === 'rework') {
  const r = await callJson('POST', '/api/peer/rework', {
    target,
    ...(note ? { note } : {}),
    ...(filePath ? { filePath } : {}),
    ...(stdinText ? { stdinText } : {}),
  });
  const t = r.task;
  process.stdout.write(
    `${t.mode === 'review' ? '已请评审者复核' : t.mode === 'plan' ? '已请方案顾问补充' : '已打回'}「${t.title}」(句柄 ${t.handle})，进入第 ${t.round} 轮${r.queued ? '（对方还在处理上一轮，意见已排队）' : ''}。`
    + '对方完成后结果会自动送回当前会话。不要等待或轮询：继续处理其他工作，没有其他工作就结束本轮。\n',
  );
  process.exit(0);
}

const result = await callJson('POST', '/api/peer/send', {
  target,
  ...(note ? { note } : {}),
  ...(filePath ? { filePath } : {}),
  ...(stdinText ? { stdinText } : {}),
  replyBack: cmd === 'ask',
  createIfAgent,
});

const verb = result.created ? '已新建协作任务并启动' : result.queued ? '已加入排队投递' : '已发送至';
if (result.replyBack) {
  process.stdout.write(
    `${verb}「${result.targetTitle}」(${result.targetAgent}, hop ${result.hop})。对方本轮完成后结果会自动回传到你的会话；请立即结束当前回合等待回传，勿轮询。\n`,
  );
} else {
  process.stdout.write(`${verb}「${result.targetTitle}」(${result.targetAgent}, hop ${result.hop})。\n`);
}
