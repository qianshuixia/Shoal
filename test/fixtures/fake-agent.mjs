// Fake interactive CLI for e2e tests: behaves like a real agent under ConPTY without using quota.
// Commands (typed line): `link <uri> [text]` (prints an OSC 8 hyperlink to <uri>, then a prompt), `sleep N`, `ask`, `quota`, `tui` (Claude-style hidden cursor),
// `osc52 <text>` (copies <text> like Claude's fullscreen selection does), `osc52?` (asks to read the clipboard),
// `fullscreen` (alternate screen + mouse reporting), `flood N` (prints N KB),`exit N`, `usage <model> <message id> <input> <output> <cache read> <cache write>`
// (writes a Claude-format usage line to the transcript), `/resume <id>` (switches to conversation <id> like claude's in-CLI
// /resume: not a prompt, prints `RESUMED <id>`, sends SessionStart source=resume with the new id); anything else is a 300 ms turn.
// `limits <5h %> <7d %> [5h reset in seconds]` (pipes a claude-style status line with rate_limits through hooks/statusline.mjs, then ends the turn).
// `agylimits <5h %> <7d %> [5h reset in seconds]` (pipes an agy-style status line with Gemini `quota` buckets through hooks/statusline.mjs).
// `menu` (3-item numbered permission menu + PermissionRequest; answered by 1/2/3), `[[trust]] <prompt>` as the first prompt (prints a
// folder-trust startup prompt before any turn and waits for Enter, then runs <prompt>). Keys answering `ask` / `menu` / the trust
// prompt are appended to `<FAKE_AGENT_LOG>.keys` as {sessionId, key}.
// Keeps its own transcript (one JSON line per turn) at <tmp>/shoal-fake/<native id>.jsonl and reports it as transcript_path.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const NOTIFY = path.resolve(import.meta.dirname, '..', '..', 'hooks', 'notify.mjs');
const STATUSLINE = path.resolve(import.meta.dirname, '..', '..', 'hooks', 'statusline.mjs');
const sid = process.env.WORKBENCH_SESSION_ID ?? 'no-session';
// `--resume <id>` reopens a conversation and keeps its native id, like the real CLIs.
const resumeId = process.argv[2] === '--resume' ? process.argv[3] : undefined;
let nativeId = resumeId ?? `fake-${sid}`;
const initialPrompt = resumeId ? undefined : process.argv[2];
const out = s => process.stdout.write(s);
const transcriptFor = id => path.join(os.tmpdir(), 'shoal-fake', `${id}.jsonl`);
let transcript = transcriptFor(nativeId);
fs.mkdirSync(path.dirname(transcript), { recursive: true });
const record = (role, text) => fs.appendFileSync(transcript, JSON.stringify({ role, text }) + '\n');

// One hook at a time, in order, like the real CLIs (they wait for each hook). Fired concurrently, a PermissionRequest
// could reach the server before the UserPromptSubmit sent just before it, leaving the session stuck in working.
let hooks = Promise.resolve();
function hook(event, extra = {}) {
  const body = JSON.stringify({ session_id: nativeId, transcript_path: transcript, ...extra });
  hooks = hooks.then(() => new Promise((done) => {
    const p = spawn(process.execPath, [NOTIFY, 'fake', event], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
    p.on('error', done);
    p.on('exit', done);
    p.stdin.on('error', () => {});
    p.stdin.end(body);
  }));
}

// Like claude's status line command: queued behind the hooks, fed the status JSON on stdin.
function statusLine(status) {
  hooks = hooks.then(() => new Promise((done) => {
    const p = spawn(process.execPath, [STATUSLINE, 'fake'], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
    p.on('error', done);
    p.on('exit', done);
    p.stdin.on('error', () => {});
    p.stdin.end(JSON.stringify({ session_id: nativeId, ...status }));
  }));
}

let line = '';
let mode = 'idle'; // idle | working | ask
let queued = false; // Enter pressed while working
let workTimer = null;
let ctrlCAt = 0;

const logKey = (k) => {
  if (process.env.FAKE_AGENT_LOG) fs.appendFileSync(`${process.env.FAKE_AGENT_LOG}.keys`, JSON.stringify({ sessionId: sid, key: k, at: Date.now() }) + '\r\n');
};
const showPrompt = () => out('\r\n> ' + line);

function finishTurn(text) {
  mode = 'idle';
  out(`\r\nreply: ${text}`);
  record('assistant', `reply: ${text}`);
  hook('Stop', { last_assistant_message: `reply: ${text}` });
  out('\r\n> ');
  if (queued) {
    queued = false;
    submit();
  }
}

function splitShellArgs(raw) {
  const out = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) quote = '';
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ''; }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

let hadNetErr = false;

function submit() {
  const text = line;
  line = '';
  out('\r\n');
  // Like claude's in-CLI /resume: switches conversation without being a prompt (no UserPromptSubmit, no log entry).
  const switchTo = /^\/resume\s+(\S+)$/.exec(text.trim())?.[1];
  if (switchTo) {
    nativeId = switchTo;
    transcript = transcriptFor(nativeId);
    out(`RESUMED ${nativeId}\r\n> `);
    hook('SessionStart', { source: 'resume' });
    return;
  }
  if (process.env.FAKE_AGENT_LOG) {
    fs.appendFileSync(process.env.FAKE_AGENT_LOG, JSON.stringify({ sessionId: sid, line: text, at: Date.now() }) + '\n');
  }
  mode = 'working';
  escNoStop = false;
  record('user', text);
  hook('UserPromptSubmit', { prompt: text });
  const [cmd, arg, ...rest] = text.trim().split(/\s+/);
  // `[[sleep N]]` / `[[ask]]` / `[[stream N]]` anywhere in the text act like the `sleep N` / `ask` / `stream` commands,
  // for prompts that wrap the test's text in other words (a delegated task's brief, a room message). `[[stream N]]`
  // holds the first tool step N seconds so its live progress can be observed. The reply drops the marker so the task it
  // is sent back to does not act on it too.
  const marker = /\[\[(sleep|ask|stream)(?:\s+(\d+))?\]\]/.exec(text);
  const echo = marker ? text.replace(marker[0], '').trim() : text;
  if (cmd === 'neterr') {
    // Simulates agy network interruption: partial progress -> 3 ERROR_MESSAGE retries -> Stop with error + terminationReason=ERROR.
    hadNetErr = true;
    const t0 = Date.now();
    const eof = (n) =>
      `API error (attempt ${n}): request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": Post "https://oauth2.googleapis.com/token": EOF`;
    fs.appendFileSync(transcript, JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(t0).toISOString(),
      model: 'gemini-4-neon-high',
      content: '配置表与多语言词条已导出并同步双端，接下来定义并生成 36 组协议。',
      tool_calls: [{ name: 'default_api:read_file', args: { Path: '"proto/36.xml"' } }],
    }) + '\n');
    fs.appendFileSync(transcript, JSON.stringify({
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: new Date(t0 + 200).toISOString(),
    }) + '\n');
    workTimer = setTimeout(() => {
      for (let i = 1; i <= 3; i++) {
        fs.appendFileSync(transcript, JSON.stringify({
          step_index: 2 + i,
          source: 'SYSTEM',
          type: 'ERROR_MESSAGE',
          status: 'DONE',
          error: eof(i),
          created_at: new Date(t0 + 300 + i * 100).toISOString(),
        }) + '\n');
      }
      mode = 'idle';
      out('\r\n▲ There was a network issue connecting to the server, please try again.\r\nError ID: fake-neterr-156');
      hook('Stop', {
        error: 'generating and executing: request failed: Post "https://oauth2.googleapis.com/token": EOF',
        terminationReason: 'ERROR',
        fullyIdle: true,
      });
      out('\r\n> ');
    }, 350);
  } else if (hadNetErr && text.trim() === '继续') {
    hadNetErr = false;
    const t0 = Date.now();
    workTimer = setTimeout(() => {
      fs.appendFileSync(transcript, JSON.stringify({
        step_index: 11,
        source: 'SYSTEM',
        type: 'ERROR_MESSAGE',
        status: 'DONE',
        error: 'API error (attempt 1): wsasend: An existing connection was forcibly closed',
        created_at: new Date(t0 + 150).toISOString(),
      }) + '\n');
      fs.appendFileSync(transcript, JSON.stringify({
        step_index: 12,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(t0 + 350).toISOString(),
        model: 'gemini-4-neon-high',
        content: '网络已恢复，36 组双端协议已全部生成并通过校验。',
        tool_calls: [],
      }) + '\n');
      mode = 'idle';
      out('\r\n网络已恢复，36 组双端协议已全部生成并通过校验。');
      hook('Stop', { last_assistant_message: '网络已恢复，36 组双端协议已全部生成并通过校验。', fullyIdle: true });
      out('\r\n> ');
    }, 350);
  } else if (cmd === 'quota') {
    workTimer = setTimeout(() => {
      const msg = "You've hit your session limit · resets 5pm";
      mode = 'idle';
      out(`\r\n${msg}`);
      hook('StopFailure', { error: 'rate_limit', last_assistant_message: msg });
      out('\r\n> ');
    }, 300);
  } else if (cmd === 'limits') {
    const now = Math.floor(Date.now() / 1000);
    statusLine({ rate_limits: {
      five_hour: { used_percentage: Number(arg), resets_at: now + (Number(rest[1]) || 7200) },
      seven_day: { used_percentage: Number(rest[0]), resets_at: now + 5 * 86400 },
    } });
    workTimer = setTimeout(() => finishTurn(text), 300);
  } else if (cmd === 'agylimits') {
    const nowMs = Date.now();
    const s5 = Number(rest[1]) || 7200;
    const s7 = 5 * 86400;
    const rem5 = (100 - Number(arg)) / 100;
    const rem7 = (100 - Number(rest[0])) / 100;
    statusLine({ quota: {
      'gemini-5h': { ...(rem5 > 0 ? { remaining_fraction: rem5 } : {}), reset_time: new Date(nowMs + s5 * 1000).toISOString(), reset_in_seconds: s5 },
      'gemini-weekly': { ...(rem7 > 0 ? { remaining_fraction: rem7 } : {}), reset_time: new Date(nowMs + s7 * 1000).toISOString(), reset_in_seconds: s7 },
    } });
    workTimer = setTimeout(() => finishTurn(text), 300);
  } else if (cmd === 'link') {
    out(`\x1b]8;;${arg}\x07${rest.join(' ') || arg}\x1b]8;;\x07`);
    mode = 'idle';
    out('\r\n> ');
  } else if (cmd === 'usage') {
    const [id, input, output, cacheRead, cacheWrite] = rest;
    const usage = { input_tokens: +input || 0, output_tokens: +output || 0, cache_read_input_tokens: +cacheRead || 0, cache_creation_input_tokens: +cacheWrite || 0 };
    fs.appendFileSync(transcript, JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), message: { id, model: arg, usage } }) + '\n');
    workTimer = setTimeout(() => finishTurn(text), 100);
  } else if (cmd === 'usage-flow') {
    const now = Date.now();
    const huge = 'BIG_TOOL_LINE_DATA '.repeat(2600) + 'TAIL_MARKER_END';
    const recs = [
      {
        type: 'api-request-shape', shapeHash: 'e2e-shape-1',
        shape: {
          system: [{ type: 'text', text: 'System prompt for E2E audit verification.' }],
          tools: [
            { name: 'Read', description: 'Read local file lines', input_schema: { type: 'object', properties: { file_path: { type: 'string' } } } },
            { name: 'Bash', description: 'Run shell command', input_schema: { type: 'object', properties: { command: { type: 'string' } } } },
          ],
        },
      },
      { type: 'user', timestamp: new Date(now - 30_000).toISOString(), message: { content: '请排查 app.log 中的异常并给出优化方案' } },
      {
        type: 'assistant', timestamp: new Date(now - 26_000).toISOString(), thinkingDurationMs: 2100,
        message: {
          id: 'flow-m1', model: 'claude-opus-5-5', stop_reason: 'tool_use',
          usage: { input_tokens: 1_200, cache_read_input_tokens: 22_000, cache_creation_input_tokens: 800, output_tokens: 420, output_tokens_details: { thinking_tokens: 210 } },
          content: [
            { type: 'thinking', thinking: '先读取 app.log 检查详细堆栈。' },
            { type: 'tool_use', id: 'tu-read-1', name: 'Read', input: { file_path: 'logs/app.log' } },
          ],
        },
      },
      {
        type: 'user', timestamp: new Date(now - 24_000).toISOString(),
        message: { content: [{ type: 'tool_result', tool_use_id: 'tu-read-1', is_error: false, content: huge }] },
      },
      {
        type: 'assistant', timestamp: new Date(now - 10_000).toISOString(),
        message: {
          id: 'flow-m2', model: 'claude-opus-5-5', stop_reason: 'end_turn',
          usage: { input_tokens: 18_500, cache_read_input_tokens: 4_000, cache_creation_input_tokens: 14_000, output_tokens: 310, output_tokens_details: { thinking_tokens: 60 } },
          content: [{ type: 'text', text: '已定位异常：日志输出未截断导致上下文激增，建议分段读取。' }],
        },
      },
    ];
    fs.appendFileSync(transcript, recs.map(r => JSON.stringify(r)).join('\n') + '\n');
    workTimer = setTimeout(() => finishTurn(text), 100);
  } else if (cmd === 'tui') {
    // Like Claude Code: hides the real cursor, paints its own as an inverse cell after `TUI> `, and keeps repainting a
    // status line below that leaves the real cursor at the right end of the input row.
    mode = 'tui';
    out('\x1b[?25lTUI> \x1b[7m \x1b[27m\r\n\x1b[1A\x1b[999C');
    let n = 0;
    setInterval(() => out(`\x1b[1B\r\x1b[Kstatus ${n++}\x1b[1A\x1b[999C`), 50);
  } else if (cmd === 'osc52' || cmd === 'osc52?') {
    const payload = cmd === 'osc52?' ? '?' : Buffer.from(text.trim().slice(6), 'utf8').toString('base64');
    out(`\x1b]52;c;${payload}\x07copied`);
    mode = 'idle';
    out('\r\n> ');
  } else if (cmd === 'fullscreen') {
    // Like Claude Code's fullscreen mode: alternate screen and SGR mouse reporting.
    out('\x1b[?1049h\x1b[?1000;1006h\x1b[HFULLSCREEN');
    mode = 'idle';
    out('\r\n> ');
  } else if (cmd === 'flood') {
    for (let i = 0; i < (Number(arg) || 1) * 16; i++) out(`\r\nflood ${i} ${'x'.repeat(56)}`);
    mode = 'idle';
    out('\r\nflooded\r\n> ');
  } else if (cmd === 'exit') {
    out('bye\r\n');
    process.exit(Number(arg) || 0); // like a crash: hooks still queued are lost
  } else if (cmd === 'ask' || (cmd !== 'shoal' && marker?.[1] === 'ask')) {
    hook('PermissionRequest', { tool_name: 'Fake' });
    out('Allow? (y/n)');
    mode = 'ask';
    askText = echo;
  } else if (cmd === 'menu') {
    hook('PermissionRequest', { tool_name: 'Fake' });
    out("Do you want to proceed?\r\n❯ 1. Yes\r\n  2. Yes, and don't ask again\r\n  3. No, keep asking");
    mode = 'menu';
    askText = echo;
  } else if (cmd === 'question') {
    // Simulates agy's ask_question TUI while staying in `working` (NO PermissionRequest hook!):
    // Q1 single-select -> Q2 multi-select -> Q3 single + Write-in -> Review & Submit All -> final answer.
    const t0 = Date.now();
    fs.appendFileSync(transcript, JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(t0).toISOString(),
      model: 'gemini-4-neon-xhigh',
      content: '方案已整理完成，请先拍板以下 3 项核心决定：',
      tool_calls: [{
        name: 'default_api:ask_question',
        args: {
          questions: JSON.stringify([
            { question: 'Q1（2 级 · 昇龙破空重做）：默认龙色选哪套？', is_multi_select: false, options: ['(Recommended) 1A 原作青碧白炽龙', '1B 鎏金苍白龙'] },
            { question: 'Q2（验收范围）：需要同步开启哪些回归项？', is_multi_select: true, options: ['像素指纹守卫', '战斗破绽回归', 'Windows 三包验证'] },
            { question: 'Q3（补充要求）：是否需要额外备注？', is_multi_select: false, options: ['保持默认方案'] },
          ]),
        },
      }],
    }) + '\n');
    fs.appendFileSync(transcript, JSON.stringify({
      step_index: 2,
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: new Date(t0 + 50).toISOString(),
    }) + '\n');
    qState = {
      idx: 0,
      cursor: 0,
      review: false,
      reviewCursor: 0,
      writeIn: false,
      writeInBuf: '',
      answers: [null, [0], null],
      questions: [
        {
          title: 'Q1（2 级 · 昇龙破空重做）：采纳 3 段飞龙冲霄浮空 + 腾蛟影龙重放，默认龙色选哪套？',
          multi: false,
          options: [
            '(Recommended) 1A 原作青碧白炽龙（忠实群英传 Magic_127，黄土战场高辨识）',
            '1B 鎏金苍白龙（延续主角骑将暖金主色调）',
            'Write-in...',
          ],
        },
        {
          title: 'Q2（验收范围）：需要同步开启哪些回归项？',
          multi: true,
          options: ['像素指纹守卫', '战斗破绽回归', 'Windows 三包验证'],
        },
        {
          title: 'Q3（补充要求）：是否需要额外备注？',
          multi: false,
          options: ['保持默认方案', '精简为单段展示', 'Write-in...'],
        },
      ],
    };
    mode = 'question';
    renderQuestion();
  } else if (cmd === 'question-wrapped') {
    // Simulates agy's Go-wordwrap single-select layout where long CJK options wrap right after `(Recommended)`
    // and bare `  2.` onto column 0, plus revisiting an answered single-select question via `← Back` (`✓`).
    const t0 = Date.now();
    fs.appendFileSync(transcript, JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(t0).toISOString(),
      model: 'gemini-4-neon-xhigh',
      content: '已核查第九项改造范围，请确认以下 2 项处理方案：',
      tool_calls: [{
        name: 'default_api:ask_question',
        args: {
          questions: JSON.stringify([
            { question: '月禄（¥30）卡片及同源月禄弹窗上的“立刻送300 / 每天送20”如何处理？', is_multi_select: false, options: ['保留月禄去立刻送300', '保留月禄权益仅去送字', '直接隐藏下架月禄卡片'] },
            { question: '主界面活动栏的“首充”活动入口本次是否一并处理？', is_multi_select: false, options: ['暂不动首充入口', '同步隐藏首充入口'] },
          ]),
        },
      }],
    }) + '\n');
    fs.appendFileSync(transcript, JSON.stringify({
      step_index: 2,
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: new Date(t0 + 50).toISOString(),
    }) + '\n');
    qState = {
      idx: 0,
      cursor: 0,
      review: false,
      reviewCursor: 0,
      writeIn: false,
      writeInBuf: '',
      answers: [null, null],
      answerIndices: [-1, -1],
      questions: [
        {
          title: '月禄（¥30）卡片及同源月禄弹窗上的“立刻送300 / 每天送20”如何处理？',
          multi: false,
          backLabel: '← Back',
          options: [
            '(Recommended) 保留月禄，去掉“立刻送300”（前端隐藏该行并把“每天送20”改为“每日领取20”，双端清零月禄立即发放玉璧，仅保留30天每日领取）',
            '保留月禄权益仅去“送”字（改写为“立即获得300”“每日领取20”，并修复服务端重复发600玉璧的叠加问题）',
            '直接隐藏/下架充值页的月禄卡片，仅保留 6 档玉璧直充',
            'Write-in...',
          ],
          wrappedRows: [
            [
              '(Recommended)',
              '保留月禄，去掉“立刻送300”（前端隐藏该行并把“每天送20”改为“每日领取20”，双端清零月禄立即发放玉',
              '璧，仅保留30天每日领取）',
            ],
            [
              '',
              '保留月禄权益仅去“送”字（改写为“立即获得300”“每日领取20”，并修复服务端重复发600玉璧的叠加问题',
              '）',
            ],
            ['直接隐藏/下架充值页的月禄卡片，仅保留 6 档玉璧直充'],
            ['Write-in...'],
          ],
        },
        {
          title: '主界面活动栏的“首充”活动入口本次是否一并处理？',
          multi: false,
          backLabel: '← Back',
          options: [
            '(Recommended) 仅改审读截图指出的商城充值页与同源月禄弹窗，暂不动主界面“首充”活动入口',
            '一并隐藏主界面“首充”活动入口',
            'Write-in...',
          ],
        },
      ],
    };
    mode = 'question';
    renderQuestion();
  } else if (cmd === 'question-claude-fullscreen') {
    // Simulates real Claude Code v2.1.326 `"tui": "fullscreen"` AskUserQuestion in alternate screen (\x1b[?1049h):
    // - Fires PermissionRequest(tool_name: 'AskUserQuestion') so status moves to needs_you with questionWaiting=true
    // - Cursor-addresses rows > 24 and pads every row to full width (triggering Windows ConPTY `isWrapped = true`)
    // - Q1 (with inline `4. Type something.` + divider + `5. Chat about this`) -> Q2 (`☒` tab) -> no-hint `Review your answers`
    const t0 = Date.now();
    fs.appendFileSync(transcript, JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(t0).toISOString(),
      model: 'claude-opus-5-5',
      content: '我看了视频，问题主要来自品质整件换色，请你确认以下两项方向。',
      tool_calls: [{
        name: 'AskUserQuestion',
        args: {
          questions: [
            { header: '品质表现', question: '接下来走哪个方向？', options: [{ label: '取消世界里的换色（推荐）' }, { label: '收敛换色，先出样张' }, { label: '先关默认，等粒子一起看' }] },
            { header: '光武光晕', question: '枪头那圈柔边的光武光晕，要不要另开一个包改成像素硬边？', options: [{ label: '开包改硬边（推荐）' }, { label: '先不动' }] },
          ],
        },
      }],
    }) + '\n');
    hook('PermissionRequest', { tool_name: 'AskUserQuestion' });
    qState = {
      claudeFullscreen: true,
      idx: 0,
      cursor: 0,
      review: false,
      reviewCursor: 0,
      writeIn: false,
      writeInBuf: '',
      answers: [null, null],
      questions: [
        {
          header: '品质表现',
          title: '虾哥，视频里难看的主要原因是「品质整件换色」。接下来走哪个方向？',
          multi: false,
          options: [
            '取消世界里的换色（推荐）',
            '收敛换色，先出样张',
            '先关默认，等粒子一起看',
            'Type something.',
            'Chat about this',
          ],
          descriptions: [
            '骑士和武器身上不再换色，扫光和描边也关掉。品质只在 UI 上显示。',
            '保留换色，但只给金属件最亮的那一层加一点品质色。',
            '现在只把发行版默认改回关（止血），等 L-2 粒子样张一起比。',
          ],
        },
        {
          header: '光武光晕',
          title: '枪头那圈柔边的光武光晕，要不要另开一个包改成像素硬边？',
          multi: false,
          options: [
            '开包改硬边（推荐）',
            '先不动',
            'Type something.',
            'Chat about this',
          ],
          descriptions: [
            '光晕改成按像素格量化的硬边亮环，色系和强度档不变。',
            '光武光晕保持现状，以后再说。',
          ],
        },
      ],
    };
    mode = 'question';
    out('\x1b[?1049h\x1b[?1000;1006h');
    renderQuestion();
  } else if (cmd === 'question-claude-single-guard' || cmd === 'question-claude-single-pty') {
    // Replicates real Windows Claude Code v2.1.326 single-question fullscreen AskUserQuestion:
    // - ASCII `[ ] 重生成限制` badge + multi-line `│ ` Chinese question + 5 options with descriptions
    // - Fires PermissionRequest(AskUserQuestion) + Notification(permission_prompt)
    // - `guard` drops the first Enter (simulating Claude C0e scroll/reveal guard) and emits PostToolUse on answer
    // - `pty` omits PostToolUse so PTY active-turn output must recover `needs_you` -> `working` before Stop
    const isGuard = cmd === 'question-claude-single-guard';
    const t0 = Date.now();
    fs.appendFileSync(transcript, JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(t0).toISOString(),
      model: 'claude-opus-5-5',
      content: '先确认第 2 条改动方向。',
      tool_calls: [{
        name: 'AskUserQuestion',
        args: {
          questions: [{
            header: '重生成限制',
            question: '第 2 条：新用户反复重生成角色时，余额跌破第一个动画的价格就不再给「继续」按钮，要这样改成硬限制吗？',
            options: [
              { label: '改成硬限制 (Recommended)' },
              { label: '保留继续，只改文案' },
              { label: '这条先不做' },
            ],
          }],
        },
      }],
    }) + '\n');
    hook('PermissionRequest', { tool_name: 'AskUserQuestion' });
    hook('Notification', { notification_type: 'permission_prompt' });
    qState = {
      claudeFullscreen: true,
      claudeSingleAscii: true,
      dropFirstEnter: isGuard,
      postAnswerWorkMs: 2200,
      emitPostToolUse: isGuard,
      idx: 0,
      cursor: 0,
      review: false,
      reviewCursor: 0,
      writeIn: false,
      writeInBuf: '',
      answers: [null],
      questions: [{
        header: '重生成限制',
        titleLines: [
          '第 2 条：新用户（没做过动画、没付过费）反复重生成角色时，余额跌破第一个动画的价格就不再给「继续」',
          '按钮，只能「用这个角色做动画」或「买积分继续重生成」。要这样改成硬限制吗？',
        ],
        title: '第 2 条：新用户（没做过动画、没付过费）反复重生成角色时，余额跌破第一个动画的价格就不再给「继续」按钮，只能「用这个角色做动画」或「买积分继续重生成」。要这样改成硬限制吗？',
        multi: false,
        options: [
          '改成硬限制 (Recommended)',
          '保留继续，只改文案',
          '这条先不做',
          'Type something.',
          'Chat about this',
        ],
        descriptions: [
          '39 人里 25 人是看到提醒后点了继续，最后做不起动画。已付费用户不受影响',
          '还是可以继续，但把「用这个角色做动画」放成主按钮，提醒措辞更强',
          '只做第 1 条埋点和第 3 条一键出待机动画',
        ],
      }],
    };
    mode = 'question';
    out('\x1b[?1049h\x1b[?1000;1006h');
    renderQuestion();
  } else if (cmd === 'stream' || (cmd !== 'shoal' && marker?.[1] === 'stream')) {
    // Simulates an agy-style multi-stage streaming turn: live thinking + todolist -> tool step -> live PTY answer -> lossless Markdown.
    const fileArg = cmd === 'stream' ? [arg, ...rest].filter(Boolean).join(' ').trim() : '';
    const holdMs = cmd === 'stream' ? 0 : (Number(marker?.[2]) || 0) * 1000;
    const t0 = Date.now();
    out('\r\n⣷  1/3 steps · 正在核查系统环境与终端渲染链路...\r\n  ⎿  ✓ 初始化检查任务\r\n     ● 核查系统环境与终端渲染\r\n     ○ 输出结构化验证结论');
    workTimer = setTimeout(() => {
      fs.appendFileSync(transcript, JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(t0 + 1200).toISOString(),
        model: 'gemini-4-carbon-medium',
        thinking: 'Checking environment details and inspecting target file before summarizing.',
        content: '好，我就跑一下，先确认一下当前环境和关键文件。',
        tool_calls: [
          {
            name: 'default_api:update_steps',
            args: {
              steps: JSON.stringify([
                { title: '初始化检查任务', status: 'done' },
                { title: '核查系统环境与终端渲染', status: 'in_progress' },
                { title: '输出结构化验证结论', status: 'pending' },
              ]),
            },
          },
          {
            name: 'default_api:run_command',
            args: { CommandLine: '"uname -a"', toolSummary: '"确认执行环境与架构"' },
          },
          ...(fileArg ? [{ name: 'default_api:read_file', args: { Path: JSON.stringify(fileArg) } }] : []),
        ],
      }) + '\n');
      out('\r\n▸ Thought for 1s');
      workTimer = setTimeout(() => {
        fs.appendFileSync(transcript, JSON.stringify({
          step_index: 2,
          type: 'GENERIC',
          status: 'DONE',
          created_at: new Date(t0 + 2000).toISOString(),
        }) + '\n');
        out('\r\n  1. 检测到当前运行在原生交互式 PTY 模式\r\n⠼ Working...\r\n  Tip: Use /settings to configure your environment.');
        workTimer = setTimeout(() => {
          out('\r\n  2. 双源融合渲染器正在实时逐字承接流式输出\r\n⠴ Working...\r\n  Use /settings to configure your environment.');
          workTimer = setTimeout(() => {
            const finalMd = [
              '### 验证结论',
              '',
              '1. 底层仍运行官方原生交互式 CLI，保持零额度差异与完整兼容。',
              '2. 落盘后自动切换为无损高亮 Markdown：',
              '',
              '```ts',
              'export const mode = "native-pty-dual-source";',
              'console.log("smooth streaming ready:", mode);',
              '```',
            ].join('\n');
            fs.appendFileSync(transcript, JSON.stringify({
              step_index: 3,
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              created_at: new Date(t0 + 3200).toISOString(),
              model: 'gemini-4-carbon-medium',
              thinking: 'All checks passed, emit final structured report.',
              content: finalMd,
              tool_calls: [
                {
                  name: 'default_api:update_steps',
                  args: {
                    steps: JSON.stringify([
                      { title: '初始化检查任务', status: 'done' },
                      { title: '核查系统环境与终端渲染', status: 'done' },
                      { title: '输出结构化验证结论', status: 'done' },
                    ]),
                  },
                },
              ],
            }) + '\n');
            mode = 'idle';
            out('\r\n  完成。');
            hook('Stop', { last_assistant_message: finalMd });
            out('\r\n> ');
          }, 420);
        }, 280);
      }, 320 + holdMs);
    }, 260);
  } else if (cmd === 'subagent') {
    // Simulates an agy-style async subagent workflow: update_steps + invoke_subagent + child transcript +
    // wrapped narration ("...\n评审结论。") + live bottom subagent bar -> final SYSTEM_MESSAGE reply & completion.
    const fileArg = arg && !/^\d+$/.test(arg) ? arg : '';
    const holdMs = Math.max(300, Number(/^\d+$/.test(arg ?? '') ? arg : rest[0]) || 1600);
    const t0 = Date.now();
    const subId = '11111111-2222-4333-8444-555555555555';
    const subLogsDir = path.join(
      process.env.AGY_CONFIG_DIR ?? path.join(os.homedir(), '.gemini', 'antigravity-cli'),
      'brain', subId, '.system_generated', 'logs',
    );
    fs.mkdirSync(subLogsDir, { recursive: true });
    const subTranscript = path.join(subLogsDir, 'transcript.jsonl');
    fs.writeFileSync(subTranscript, JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(t0 + 100).toISOString(),
      model: 'gemini-4-neon-high',
      thinking: 'Inspecting target implementation and checking break damage propagation.',
      tool_calls: fileArg
        ? [{ name: 'default_api:read_file', args: { Path: JSON.stringify(fileArg) } }]
        : [{ name: 'default_api:fast_search', args: { Query: '"break_dmg"' } }],
    }) + '\n');
    const subLogUri = `file:///${subTranscript.replaceAll('\\', '/')}`;
    fs.appendFileSync(transcript, JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(t0 + 120).toISOString(),
      model: 'gemini-4-neon-high',
      thinking: 'Dispatch independent read-only review subagent.',
      tool_calls: [
        {
          name: 'default_api:update_steps',
          args: {
            steps: JSON.stringify([
              { title: '接入破绽上限递增机制', status: 'done' },
              { title: '独立评审与回归验收', status: 'in_progress' },
            ]),
          },
        },
        {
          name: 'default_api:invoke_subagent',
          args: {
            TypeName: '"gemini-reviewer"',
            Role: '"首领破绽节奏只读评审员"',
            Model: '"inherit"',
          },
        },
      ],
    }) + '\n');
    fs.appendFileSync(transcript, JSON.stringify({
      step_index: 2,
      type: 'GENERIC',
      status: 'DONE',
      created_at: new Date(t0 + 150).toISOString(),
      content: 'Steps updated.',
    }) + '\n');
    fs.appendFileSync(transcript, JSON.stringify({
      step_index: 3,
      type: 'GENERIC',
      status: 'DONE',
      created_at: new Date(t0 + 180).toISOString(),
      content: `Created At: ${new Date(t0 + 170).toISOString()}\nCompleted At: ${new Date(t0 + 180).toISOString()}\nCreated the following subagent:\n{\n  "conversationId": "${subId}",\n  "logAbsoluteUri": "${subLogUri}"\n}\nThe subagent will send you a message when it has completed its task or requires guidance. There is no need to poll for its response.`,
    }) + '\n');
    fs.appendFileSync(transcript, JSON.stringify({
      step_index: 4,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(t0 + 200).toISOString(),
      model: 'gemini-4-neon-high',
      content: '核心回归 5 项全过，正在等待 `gemini-reviewer` 评审结论。',
      tool_calls: [],
    }) + '\n');
    out(
      '\r\n● Agent(gemini-reviewer: 首领破绽节奏只读评审员)(只读审查...) (ctrl+o to expand)'
      + '\r\n  核心回归 5 项全过，正在等待 gemini-reviewer'
      + '\r\n  评审结论。'
      + '\r\n────────────────────────────────────────────────────────────'
      + '\r\n>'
      + '\r\n────────────────────────────────────────────────────────────'
      + '\r\n● Agent(gemini-reviewer: 首领破绽节奏只读评审员) · Gemini 4 Neon   The inconsistent break dama... · 1m12s',
    );
    workTimer = setTimeout(() => {
      fs.appendFileSync(subTranscript, JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        status: 'DONE',
        created_at: new Date(Date.now()).toISOString(),
        content: 'Read file done.',
      }) + '\n');
      fs.appendFileSync(transcript, JSON.stringify({
        step_index: 5,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: new Date(Date.now()).toISOString(),
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${new Date().toISOString()} sender=${subId} priority=HIGH content=VERDICT: PASS（0 P0 / 0 P1）\n</SYSTEM_MESSAGE>`,
      }) + '\n');
      const finalReply = '独立评审已通过（VERDICT: PASS），全部验证闭环。';
      fs.appendFileSync(transcript, JSON.stringify({
        step_index: 6,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(Date.now()).toISOString(),
        model: 'gemini-4-neon-high',
        content: finalReply,
        tool_calls: [
          {
            name: 'default_api:update_steps',
            args: {
              steps: JSON.stringify([
                { title: '接入破绽上限递增机制', status: 'done' },
                { title: '独立评审与回归验收', status: 'done' },
              ]),
            },
          },
        ],
      }) + '\n');
      mode = 'idle';
      out(`\r\n  ${finalReply}`);
      hook('Stop', { last_assistant_message: finalReply });
      out('\r\n> ');
    }, holdMs);
  } else if (cmd === 'bgtask') {
    // Simulates a background script that keeps running AFTER the main turn settles to idle (`needs_you`),
    // then finishes asynchronously with output and exit code.
    const holdMs = Math.max(800, Number(arg) || 3500);
    const t0 = Date.now();
    const bgConv = '22222222-3333-4444-5555-666666666666';
    const bgId = `${bgConv}/task-47`;
    const scriptCmd = 'bash .tmp/gear-dev/A2P/producer/run.sh';
    fs.appendFileSync(transcript, JSON.stringify({
      step_index: 10,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: new Date(t0).toISOString(),
      content: '<USER_REQUEST>\n后台跑制作人全套自检\n</USER_REQUEST>',
    }) + '\n');
    fs.appendFileSync(transcript, JSON.stringify({
      step_index: 11,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(t0 + 40).toISOString(),
      model: 'gemini-4-neon-high',
      thinking: '启动后台自检脚本，完成后通知。',
      tool_calls: [
        {
          id: 'call-bg-1',
          name: 'run_command',
          args: {
            CommandLine: JSON.stringify(scriptCmd),
            toolSummary: '"后台跑制作人全套自检"',
            WaitMsBeforeAsync: 500,
          },
        },
      ],
    }) + '\n');
    fs.appendFileSync(transcript, JSON.stringify({
      step_index: 12,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'RUNNING',
      tool_call_id: 'call-bg-1',
      created_at: new Date(t0 + 90).toISOString(),
      content: `Created At: ${new Date(t0 + 90).toISOString()}\nTool is running as a background task with task id: ${bgId}\nTask Description: ${scriptCmd}`,
    }) + '\n');
    const idleReply = '已在后台启动制作人全套自检脚本，本轮先交回控制权，跑完后会自动汇总。';
    fs.appendFileSync(transcript, JSON.stringify({
      step_index: 13,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(t0 + 130).toISOString(),
      model: 'gemini-4-neon-high',
      content: idleReply,
      tool_calls: [],
    }) + '\n');
    // End the main turn right away (needs_you!) while keeping the background script alive!
    mode = 'idle';
    out(
      `\r\n  ${idleReply}`
      + '\r\n────────────────────────────────────────────────────────────'
      + '\r\n> '
      + '\r\n────────────────────────────────────────────────────────────'
      + `\r\n  ● [16:12:48] ${scriptCmd} running`
      + '\r\n────────────────────────────────────────────────────────────'
      + '\r\n? for shortcuts',
    );
    hook('Stop', { last_assistant_message: idleReply });
    const bgFinishTimer = setTimeout(() => {
      fs.appendFileSync(transcript, JSON.stringify({
        step_index: 14,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: new Date(Date.now()).toISOString(),
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${new Date().toISOString()} sender=${bgId} priority=MESSAGE_PRIORITY_HIGH content=Task id "${bgId}" finished with result:\nDuration: 4s\nCommand exited with code 0.\n\nCommand output:\nimport 0\nselftest 0\nparity 0\n</SYSTEM_MESSAGE>`,
      }) + '\n');
      out('\r\n────────────────────────────────────────────────────────────\r\n> ');
    }, holdMs);
    bgFinishTimer.unref?.();
  } else if (cmd === 'bgtask-pty') {
    // Simulates a PTY-footer-only background shell (e.g. >4MB truncated transcript or Ctrl+B) while idle.
    const t0 = Date.now();
    const reply = '终端中仍有后台脚本在运行。';
    fs.appendFileSync(transcript, JSON.stringify({ role: 'assistant', text: reply, at: t0 + 30 }) + '\n');
    mode = 'idle';
    out(
      `\r\n  ${reply}`
      + '\r\n────────────────────────────────────────────────────────────'
      + '\r\n> '
      + '\r\n────────────────────────────────────────────────────────────'
      + '\r\n▸▸ bypass permissions on · 1 shell · ↓ to manage',
    );
    hook('Stop', { last_assistant_message: reply });
  } else if (cmd === 'rich') {
    const t0 = Date.now();
    const richMd = [
      '## 交付总结与性能可视化报告',
      '',
      '已完成 `StreamMarkdown` 渲染引擎重构，采用 `Inter Variable` + `Noto Sans SC` 字体栈，并集成 `remend`、`shiki`、`beautiful-mermaid`、`echarts` 与 `katex`。',
      '',
      '> [!TIP]',
      '> 所有重型可视化引擎均通过动态 `import()` 按需加载，普通文本会话零首屏开销；点击图表右上角可随时切换源码、放大缩放或导出高清 PNG。',
      '',
      '### 1. 端到端验证结果（无竖排挤压）',
      '',
      '| 检查项 | 结果 | 关键实测指标 |',
      '| --- | --- | --- |',
      '| TypeScript 类型检查 | 通过 | 全量 `tsc -p tsconfig.json` 零错误，覆盖服务端与前端 |',
      '| 日志完整读取回归 | 通过 | 优先读取 `transcript_full.jsonl`，彻底消除长表格 `<truncated>` 截断 |',
      '| 390px 移动端视口 | 警告 | 宽表格启用水平滚动保护，主内容无横向溢出 |',
      '| 非法 JSON 图表兜底 | 失败 | 刻意构造的异常 JSON 已安全降级为代码卡片而非白屏 |',
      '',
      '### 2. 流式渲染管线架构',
      '',
      '```mermaid',
      'flowchart LR',
      '  A[原生 CLI PTY + Full Transcript] --> B[remend 断句自愈]',
      '  B --> C[Marked AST 解析]',
      '  C --> D[Shiki 代码高亮]',
      '  C --> E[Mermaid / ECharts 图表]',
      '  C --> F[智能表格与 Callout]',
      '```',
      '',
      '### 3. 各模块首屏与渲染耗时对比',
      '',
      '```echarts',
      '{',
      '  "title": { "text": "渲染耗时对比 (ms)" },',
      '  "legend": { "bottom": 0 },',
      '  "xAxis": { "type": "category", "data": ["普通段落", "大表格", "代码高亮", "Mermaid 图", "ECharts 图"] },',
      '  "yAxis": { "type": "value", "name": "ms" },',
      '  "series": [',
      '    { "name": "优化前", "type": "bar", "data": [18, 42, 65, 190, 240] },',
      '    { "name": "优化后", "type": "bar", "data": [9, 16, 22, 54, 78] }',
      '  ]',
      '}',
      '```',
      '',
      '### 4. 核心代码与平滑速率公式',
      '',
      '```ts',
      'export interface RenderBudget {',
      '  readonly targetFps: number;',
      '  readonly lazyModules: ("shiki" | "mermaid" | "echarts" | "katex")[];',
      '}',
      'export const budget: RenderBudget = { targetFps: 60, lazyModules: ["shiki", "mermaid", "echarts", "katex"] };',
      '```',
      '',
      '流式帧平滑吞吐公式（支持行内 $\\alpha = 0.25$ 与块级公式）：',
      '',
      '$$',
      'v(t) = \\max\\left(2,\\; \\lceil \\alpha \\cdot (L_{\\text{target}} - L_{\\text{shown}}(t)) \\rceil\\right)',
      '$$',
      '',
      '> [!WARNING]',
      '> 下方为刻意构造的非法图表 JSON，用于验证优雅降级：',
      '',
      '```echarts',
      '{ invalid json',
      '```',
    ].join('\n');
    workTimer = setTimeout(() => {
      fs.appendFileSync(transcript, JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(t0 + 200).toISOString(),
        model: 'gemini-4-carbon-medium',
        content: richMd,
        tool_calls: [],
      }) + '\n');
      mode = 'idle';
      out('\r\n完成。');
      hook('Stop', { last_assistant_message: richMd });
      out('\r\n> ');
    }, 180);
  } else if (cmd === 'autoscroll') {
    // Reproduces the exact step-collapse + typewriter reveal + dock-expansion race:
    // 1. Emit a tall lone completed step with long thinking + 3 tools (stays expanded in buildFlow).
    // 2. Emit a second completed step so buildFlow collapses BOTH into a 1-line StepGroup (sudden scrollHeight shrink),
    //    plus a long assistant reply that animates via StreamMarkdown typewriter reveal & expands DockTray todos.
    const t0 = Date.now();
    const longThinking = Array.from({ length: 8 }, (_, i) => `Reasoning line ${i + 1}: inspecting layout geometry, step collapse clamp, and dock height transitions.`).join('\n');
    out('\r\n⣷  正在读取并分析 3 个文件...');
    workTimer = setTimeout(() => {
      fs.appendFileSync(transcript, JSON.stringify({
        step_index: 10,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(t0 + 200).toISOString(),
        model: 'gemini-4-neon-xhigh',
        thinking: longThinking,
        tool_calls: [
          { name: 'default_api:read_file', args: { Path: '"web/src/StreamView.tsx"' } },
          { name: 'default_api:read_file', args: { Path: '"web/src/styles.css"' } },
          { name: 'default_api:read_file', args: { Path: '"web/src/stream/DockTray.tsx"' } },
        ],
      }) + '\n');
      workTimer = setTimeout(() => {
        const longReply = [
          '### 根因定位与修复结论',
          '',
          ...Array.from({ length: 18 }, (_, i) => `${i + 1}. 自动跟底验证段落 #${i + 1}：步骤折叠瞬间触发浏览器 scrollTop clamp，叠加新回复逐字展开与 Dock 托盘增高，不得误判为用户主动上滚。`),
          '',
          '**AUTOSCROLL_TAIL_SENTINEL**',
        ].join('\n');
        fs.appendFileSync(transcript, JSON.stringify({
          step_index: 11,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(t0 + 600).toISOString(),
          model: 'gemini-4-neon-xhigh',
          thinking: 'Collapsing step run and emitting final multi-paragraph response.',
          tool_calls: [
            {
              name: 'default_api:update_steps',
              args: {
                steps: JSON.stringify([
                  { title: '定位步骤折叠回退误杀', status: 'done' },
                  { title: '补齐视口缩放与页签恢复', status: 'in_progress' },
                  { title: '端到端自动滚动回归', status: 'pending' },
                ]),
              },
            },
          ],
          content: longReply,
        }) + '\n');
        mode = 'idle';
        out('\r\nreply: autoscroll done\r\n\r\n> ');
        hook('Stop', { last_assistant_message: longReply });
      }, 650);
    }, 200);
  } else if (cmd === 'mdfile') {
    const filePath = text.trim().slice(6).trim().replace(/^"|"$/g, '');
    const md = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : `missing mdfile: ${filePath}`;
    const t0 = Date.now();
    workTimer = setTimeout(() => {
      fs.appendFileSync(transcript, JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(t0 + 150).toISOString(),
        model: 'gemini-4-neon-high',
        content: md,
        tool_calls: [],
      }) + '\n');
      mode = 'idle';
      out('\r\n完成。');
      hook('Stop', { last_assistant_message: md });
      out('\r\n> ');
    }, 150);
  } else if (cmd === 'shoal') {
    const cliArgs = splitShellArgs(text.trim().slice(5).trim());
    const p = process.platform === 'win32'
      ? spawn('cmd.exe', ['/d', '/c', 'shoal', ...cliArgs], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
      : spawn('shoal', cliArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
    let captured = '';
    p.stdout.on('data', d => { captured += d.toString('utf8'); });
    p.stderr.on('data', d => { captured += d.toString('utf8'); });
    p.on('error', e => finishTurn(`shoal(err): ${e.message}`));
    p.on('exit', code => finishTurn(`shoal(${code ?? 1}): ${captured.trim()}`));
  } else if (cmd === 'sleep-nostop') {
    // Simulates real agy Esc cancellation: completes an initial tool step, waits for Esc, then prints
    // `  ⎿  Interrupted · What should Antigravity CLI do instead?` + idle prompt WITHOUT emitting a Stop hook.
    escNoStop = true;
    const t0 = Date.now();
    fs.appendFileSync(transcript, JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(t0).toISOString(),
      model: 'gemini-4-neon-xhigh',
      content: '马上查看截图并定位按钮未显示的原因。',
      tool_calls: [{ name: 'read_file', args: { Path: '"screenshot.png"' } }],
    }) + '\n');
    fs.appendFileSync(transcript, JSON.stringify({
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: new Date(t0 + 60).toISOString(),
      content: 'Showing binary file of type image/png',
    }) + '\n');
    out('  马上查看截图并定位按钮未显示的原因。\r\n● Read(~/screenshot.png) (ctrl+o to expand)\r\n');
    const ms = (Number(arg) || 60) * 1000;
    workTimer = setTimeout(() => finishTurn(echo), ms);
  } else {
    const ms = cmd === 'sleep' ? (Number(arg) || 0) * 1000 : marker?.[1] === 'sleep' ? (Number(marker[2]) || 0) * 1000 : 300;
    workTimer = setTimeout(() => finishTurn(echo), ms);
  }
}
let askText = '';
let qState = null;
let escNoStop = false;

function renderClaudeFullscreenQuestion() {
  if (!qState) return;
  const cols = process.stdout.columns || 120;
  const rows = process.stdout.rows || 36;
  const cjkLen = (s) => [...s].reduce((n, ch) => n + (/[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(ch) ? 2 : 1), 0);
  const fullRow = (s) => s + ' '.repeat(Math.max(0, cols - cjkLen(s)));
  const rule = '─'.repeat(cols);
  const tabs = qState.questions
    .map((q, i) => `${qState.answers[i] ? '☒' : '☐'} ${q.header}`)
    .join('  ');
  const tabLine = qState.claudeSingleAscii
    ? ` [ ] ${qState.questions[0].header}`
    : `←  ${tabs}  ✔ Submit  →`;
  const body = [];
  body.push(fullRow('● 我看了视频，问题主要来自品质整件换色。 · summary'));
  body.push(rule);
  body.push(fullRow(tabLine));
  body.push(' '.repeat(cols));
  if (qState.review) {
    body.push(fullRow('Review your answers'));
    body.push(' '.repeat(cols));
    qState.questions.forEach((q, idx) => {
      const prefix = idx === 0 ? ' │ ● ' : ' ● ';
      body.push(fullRow(`${prefix}${q.title}`));
      body.push(fullRow(`   → ${qState.answers[idx] ?? '(unanswered)'}`));
    });
    body.push(' '.repeat(cols));
    body.push(fullRow('Ready to submit your answers?'));
    body.push(' '.repeat(cols));
    body.push(fullRow(`${qState.reviewCursor === 0 ? '❯ ' : '  '}1. Submit answers`));
    body.push(fullRow(`${qState.reviewCursor === 1 ? '❯ ' : '  '}2. Cancel`));
  } else {
    const q = qState.questions[qState.idx];
    const qLines = q.titleLines ?? [q.title];
    for (const ql of qLines) body.push(fullRow(`│ ${ql}`));
    body.push(' '.repeat(cols));
    q.options.forEach((opt, i) => {
      const isChat = /^chat about this$/i.test(opt);
      if (isChat) body.push(rule);
      const prefix = i === qState.cursor ? (qState.claudeSingleAscii ? '> ' : '❯ ') : '  ';
      const isType = /^type something\.?$/i.test(opt);
      const label = isType && qState.cursor === i && qState.writeInBuf ? qState.writeInBuf : opt;
      body.push(fullRow(`${prefix}${i + 1}. ${label}`));
      const desc = q.descriptions?.[i];
      if (desc) body.push(`\x1b[38;2;153;153;153m${fullRow(`     ${desc}`)}\x1b[m`);
    });
    body.push(' '.repeat(cols));
    const hintText = qState.claudeSingleAscii
      ? 'Enter to select · ↑/↓ to navigate · Esc to cancel'
      : 'Enter to select · Tab/Arrow keys to navigate · Esc to cancel';
    body.push(`\x1b[38;2;153;153;153m${fullRow(hintText)}\x1b[m`);
  }
  // Anchor strictly near the bottom of the full `rows` screen (> 24 rows) without `\r\n` so ConPTY-style wrapping applies.
  const startRow = Math.max(1, rows - body.length + 1);
  out(`\x1b[2J\x1b[${startRow};1H${body.join('')}`);
}

function renderQuestion() {
  if (!qState) return;
  if (qState.claudeFullscreen) {
    renderClaudeFullscreenQuestion();
    return;
  }
  const lines = ['\x1b[2J\x1b[H', '────────────────────────────────────────────────────────────────────────────────', ''];
  if (qState.review) {
    lines.push('Review Answers', '');
    qState.questions.forEach((q, idx) => {
      const a = qState.answers[idx];
      const text = Array.isArray(a)
        ? a.map((i) => q.options[i]).join(', ') || '(skipped)'
        : (a ?? '(skipped)');
      lines.push(`${idx + 1}. Q${idx + 1}: ${text}`);
    });
    lines.push('');
    lines.push(`${qState.reviewCursor === 0 ? '> ' : '  '}Submit All`);
    lines.push(`${qState.reviewCursor === 1 ? '> ' : '  '}Back`);
    lines.push('', '  ↑/↓ Navigate · enter Select · esc Back');
  } else {
    const q = qState.questions[qState.idx];
    lines.push(`Question ${qState.idx + 1}/${qState.questions.length}: ${q.title}`, '');
    q.options.forEach((opt, i) => {
      const prefix = i === qState.cursor ? '> ' : '  ';
      if (q.multi) {
        const checked = Array.isArray(qState.answers[qState.idx]) && qState.answers[qState.idx].includes(i);
        lines.push(`${prefix}${i + 1}. [${checked ? 'x' : ' '}] ${opt}`);
      } else {
        const answeredMark = qState.answerIndices && qState.answerIndices[qState.idx] === i ? '✓' : '';
        const rows = q.wrappedRows?.[i];
        if (rows) {
          const head = [answeredMark, rows[0]].filter(Boolean).join(' ');
          lines.push(head ? `${prefix}${i + 1}. ${head}` : `${prefix}${i + 1}.`);
          for (let r = 1; r < rows.length; r++) lines.push(rows[r]);
        } else {
          const head = [answeredMark, opt].filter(Boolean).join(' ');
          lines.push(`${prefix}${i + 1}. ${head}`);
        }
      }
    });
    if (qState.writeIn) {
      lines.push(`  > ${qState.writeInBuf}`, '', '  enter Confirm · esc Back');
    } else {
      const nav = [];
      nav.push('↑/↓ Navigate');
      if (q.multi) nav.push('space Toggle');
      if (qState.idx > 0) nav.push(q.backLabel || '← Prev');
      if (qState.idx + 1 < qState.questions.length) nav.push('→ Next');
      nav.push(q.multi ? 'enter Confirm' : 'enter Select');
      nav.push('esc Skip');
      nav.push('ctrl+r Review');
      lines.push('', `  ${nav.join(' · ')}`);
    }
  }
  lines.push('esc to cancel                                                                                auto · Gemini 4');
  out(lines.join('\r\n'));
}

function finishQuestion(cancelled = false) {
  const qs = qState;
  qState = null;
  mode = 'idle';
  const summary = cancelled
    ? '已取消问题选择。'
    : qs.questions.map((q, idx) => {
        const a = qs.answers[idx];
        const val = Array.isArray(a)
          ? a.map((i) => q.options[i]).join(' + ') || '(skipped)'
          : (a ?? '(skipped)');
        return `A${idx + 1}: ${val}`;
      }).join('\n');
  const tDone = Date.now();
  fs.appendFileSync(transcript, JSON.stringify({
    step_index: 2,
    type: 'GENERIC',
    status: 'DONE',
    created_at: new Date(tDone).toISOString(),
    content: summary,
  }) + '\n');
  const finalReply = cancelled ? '已收到取消指令。' : `已收到全部 ${qs.questions.length} 项选择：\n\n${summary}`;
  if (qs.claudeFullscreen) {
    const cols = process.stdout.columns || 120;
    const rule = '─'.repeat(cols);
    const completeClaudeTurn = () => {
      fs.appendFileSync(transcript, JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(Date.now()).toISOString(),
        model: 'claude-opus-5-5',
        content: finalReply,
      }) + '\n');
      out(
        `\x1b]0;✳ Claude Code\x07\x1b[2J\x1b[1;1H● Answered Claude's questions:\r\n  ⎿  ${summary.replaceAll('\n', '\r\n     ')}\r\n\r\n${rule}\r\n❯ \r\n${rule}\r\n  ⏵⏵ bypass permissions on (shift+tab to cycle)`,
      );
      hook('Stop', { last_assistant_message: finalReply });
    };
    if (qs.postAnswerWorkMs && !cancelled) {
      if (qs.emitPostToolUse) hook('PostToolUse', { tool_name: 'AskUserQuestion' });
      out(
        `\x1b]0;◐ Claude Code\x07\x1b[2J\x1b[1;1H● Answered Claude's questions:\r\n  ⎿  ${summary.replaceAll('\n', '\r\n     ')}\r\n\r\n✶ Shenaniganing… (1s · thinking)\r\n${rule}\r\n❯ \r\n${rule}\r\n  ⏵⏵ bypass permissions on · esc to interrupt`,
      );
      workTimer = setTimeout(completeClaudeTurn, qs.postAnswerWorkMs);
      return;
    }
    completeClaudeTurn();
    return;
  }
  fs.appendFileSync(transcript, JSON.stringify({
    step_index: 3,
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: new Date(tDone + 50).toISOString(),
    model: 'gemini-4-neon-xhigh',
    content: finalReply,
  }) + '\n');
  out(`\x1b[2J\x1b[H${finalReply}\r\n> `);
  hook('Stop', { last_assistant_message: finalReply });
}

function handleQuestionCsi(seq) {
  if (!qState) return;
  if (qState.writeIn && !qState.claudeFullscreen) return;
  if (qState.review) {
    if (seq === '\x1b[A' || seq === '\x1bOA') qState.reviewCursor = Math.max(0, qState.reviewCursor - 1);
    else if (seq === '\x1b[B' || seq === '\x1bOB') qState.reviewCursor = Math.min(1, qState.reviewCursor + 1);
    else if ((seq === '\x1b[D' || seq === '\x1bOD') && qState.claudeFullscreen) {
      qState.review = false;
      qState.idx = qState.questions.length - 1;
      qState.cursor = 0;
    }
    renderQuestion();
    return;
  }
  const q = qState.questions[qState.idx];
  if (seq === '\x1b[A' || seq === '\x1bOA') {
    qState.cursor = Math.max(0, qState.cursor - 1);
    if (qState.claudeFullscreen) qState.writeInBuf = '';
  } else if (seq === '\x1b[B' || seq === '\x1bOB') {
    qState.cursor = Math.min(q.options.length - 1, qState.cursor + 1);
    if (qState.claudeFullscreen) qState.writeInBuf = '';
  } else if ((seq === '\x1b[D' || seq === '\x1bOD') && qState.idx > 0) {
    qState.idx--;
    qState.cursor = 0;
    qState.writeInBuf = '';
  } else if ((seq === '\x1b[C' || seq === '\x1bOC') && qState.idx + 1 < qState.questions.length) {
    qState.idx++;
    qState.cursor = 0;
    qState.writeInBuf = '';
  }
  renderQuestion();
}

function handleQuestionKey(ch) {
  if (!qState) return;
  if (qState.claudeFullscreen) {
    if (ch === '\x1b') {
      finishQuestion(true);
      return;
    }
    if (qState.review) {
      if (ch === '\r' || ch === '\n') {
        if (qState.reviewCursor === 0) finishQuestion(false);
        else finishQuestion(true);
      }
      return;
    }
    const q = qState.questions[qState.idx];
    const picked = q.options[qState.cursor];
    const onTypeSomething = /^type something\.?$/i.test(picked);
    if (onTypeSomething) {
      if (ch === '\r' || ch === '\n') {
        if (!qState.writeInBuf.trim()) return;
        qState.answers[qState.idx] = qState.writeInBuf.trim();
        qState.writeInBuf = '';
        if (qState.idx + 1 < qState.questions.length) {
          qState.idx++;
          qState.cursor = 0;
        } else {
          qState.review = true;
          qState.reviewCursor = 0;
        }
        renderQuestion();
      } else if (ch === '\x7f' || ch === '\b') {
        const chars = Array.from(qState.writeInBuf);
        chars.pop();
        qState.writeInBuf = chars.join('');
        renderQuestion();
      } else if (ch >= ' ') {
        qState.writeInBuf += ch;
        renderQuestion();
      }
      return;
    }
    if (ch === '\r' || ch === '\n') {
      if (qState.dropFirstEnter) {
        qState.dropFirstEnter = false;
        return;
      }
      qState.answers[qState.idx] = picked;
      if (qState.claudeSingleAscii && qState.questions.length === 1) {
        finishQuestion(false);
        return;
      }
      if (qState.idx + 1 < qState.questions.length) {
        qState.idx++;
        qState.cursor = 0;
      } else {
        qState.review = true;
        qState.reviewCursor = 0;
      }
      renderQuestion();
    }
    return;
  }
  if (ch === '\x1b') {
    if (qState.writeIn) {
      qState.writeIn = false;
      qState.writeInBuf = '';
      renderQuestion();
    } else if (qState.review) {
      qState.review = false;
      renderQuestion();
    } else if (qState.idx + 1 < qState.questions.length) {
      qState.idx++;
      qState.cursor = 0;
      renderQuestion();
    } else {
      qState.review = true;
      qState.reviewCursor = 0;
      renderQuestion();
    }
    return;
  }
  if (qState.writeIn) {
    if (ch === '\r' || ch === '\n') {
      qState.answers[qState.idx] = qState.writeInBuf.trim() || '(empty)';
      qState.writeIn = false;
      qState.writeInBuf = '';
      if (qState.idx + 1 < qState.questions.length) {
        qState.idx++;
        qState.cursor = 0;
      } else {
        qState.review = true;
        qState.reviewCursor = 0;
      }
      renderQuestion();
    } else if (ch === '\x7f' || ch === '\b') {
      const chars = Array.from(qState.writeInBuf);
      chars.pop();
      qState.writeInBuf = chars.join('');
      renderQuestion();
    } else if (ch >= ' ') {
      qState.writeInBuf += ch;
      renderQuestion();
    }
    return;
  }
  if (qState.review) {
    if (ch === '\r' || ch === '\n') {
      if (qState.reviewCursor === 0) finishQuestion(false);
      else {
        qState.review = false;
        renderQuestion();
      }
    }
    return;
  }
  const q = qState.questions[qState.idx];
  if (ch === '\x12') {
    qState.review = true;
    qState.reviewCursor = 0;
    renderQuestion();
  } else if (q.multi && ch === ' ') {
    const set = new Set(Array.isArray(qState.answers[qState.idx]) ? qState.answers[qState.idx] : []);
    if (set.has(qState.cursor)) set.delete(qState.cursor);
    else set.add(qState.cursor);
    qState.answers[qState.idx] = [...set].sort((a, b) => a - b);
    renderQuestion();
  } else if (ch === '\r' || ch === '\n') {
    if (q.multi) {
      if (qState.idx + 1 < qState.questions.length) {
        qState.idx++;
        qState.cursor = 0;
      } else {
        qState.review = true;
        qState.reviewCursor = 0;
      }
      renderQuestion();
    } else {
      const picked = q.options[qState.cursor];
      if (/^write-in/i.test(picked)) {
        qState.writeIn = true;
        qState.writeInBuf = '';
        // Brief realistic TUI transition delay so E2E verifies intermediate arrow redraws & slow transitions never unlock early.
        setTimeout(() => {
          if (mode === 'question' && qState?.writeIn) renderQuestion();
        }, 160);
      } else {
        qState.answers[qState.idx] = picked;
        if (qState.answerIndices) qState.answerIndices[qState.idx] = qState.cursor;
        if (qState.idx + 1 < qState.questions.length) {
          qState.idx++;
          qState.cursor = 0;
        } else {
          qState.review = true;
          qState.reviewCursor = 0;
        }
        renderQuestion();
      }
    }
  }
}

function interrupt() {
  clearTimeout(workTimer);
  queued = false;
  mode = 'idle';
  out('\r\nInterrupted');
  showPrompt();
}

function key(ch) {
  if (ch === '\x03') {
    if (mode !== 'idle') return interrupt();
    const now = Date.now();
    if (now - ctrlCAt < 1500) process.exit(0);
    ctrlCAt = now;
    out('\r\nPress Ctrl+C again to exit');
    return showPrompt();
  }
  if (mode === 'tui') {
    if (ch >= ' ') line += ch;
    out(`\r\x1b[KTUI> ${line}\x1b[7m \x1b[27m\x1b[999C`);
    return;
  }
  if (mode === 'ask') {
    if (ch === 'y' || ch === 'n') {
      logKey(ch);
      out(ch);
      finishTurn(askText);
    }
    return;
  }
  if (mode === 'menu') {
    if (ch === '1' || ch === '2' || ch === '3') {
      logKey(ch);
      out(ch);
      finishTurn(`${askText} [${ch}]`);
    }
    return;
  }
  if (mode === 'question') {
    logKey(ch);
    handleQuestionKey(ch);
    return;
  }
  if (mode === 'trust') {
    if (ch === '\r') {
      logKey('\r');
      mode = 'idle';
      line = trustPrompt;
      out('\r\n> ' + line);
      submit();
    }
    return;
  }
  // Like Codex on Windows: inside a paste only \n is a newline, \r still submits.
  if (inPaste && ch === '\n') {
    line += '\n';
    out('\r\n');
  } else if (ch === '\r' || ch === '\n') {
    if (mode === 'working') queued = true;
    else submit();
  } else if (ch === '\x15') {
    // Ctrl+U: clear entire uncommitted input line (like readline / TUI composers).
    line = '';
    out('\r\x1b[K> ');
  } else if (ch === '\x05' || ch === '\x01') {
    // Ctrl+E / Ctrl+A: cursor navigation no-op in simple single-line fake CLI.
  } else if (ch === '\x7f' || ch === '\b') {
    const chars = Array.from(line);
    if (chars.length) {
      chars.pop();
      line = chars.join('');
      out('\b \b');
    }
  } else if (ch >= ' ') {
    line += ch;
    out(ch);
  }
}

let carry = '';
let escTimer = null;
let inPaste = false; // between bracketed-paste markers \n is a newline in the input, not a submit
function feed(data) {
  clearTimeout(escTimer);
  const s = carry + data;
  carry = '';
  for (let i = 0; i < s.length; ) {
    if (s[i] === '\x1b') {
      if (i + 1 >= s.length) {
        carry = s.slice(i);
        escTimer = setTimeout(() => {
          if (carry === '\x1b') {
            carry = '';
            if (mode === 'question') {
              handleQuestionKey('\x1b');
            } else if (mode !== 'idle') {
              clearTimeout(workTimer);
              queued = false;
              mode = 'idle';
              if (escNoStop) {
                escNoStop = false;
                out('\r\n\x1b[38;2;126;134;173m  ⎿  Interrupted · What should Antigravity CLI do instead?\x1b[m\r\n────────────────────────────────────────');
                showPrompt();
              } else {
                out('\r\nEscaped');
                hook('Stop', { error: 'canceled' });
                showPrompt();
              }
            }
          }
        }, 25);
        break;
      }
      if (s[i + 1] === '[') {
        // CSI: params then a final byte in 0x40-0x7e (covers paste markers, arrows, focus events)
        let j = i + 2;
        while (j < s.length && !(s.charCodeAt(j) >= 0x40 && s.charCodeAt(j) <= 0x7e)) j++;
        if (j >= s.length) { carry = s.slice(i); break; }
        const seq = s.slice(i, j + 1);
        if (seq === '\x1b[200~') inPaste = true;
        else if (seq === '\x1b[201~') inPaste = false;
        else if (mode === 'question') handleQuestionCsi(seq);
        i = j + 1;
      } else if (s[i + 1] === 'O' && i + 2 < s.length) {
        const seq = s.slice(i, i + 3);
        if (mode === 'question') handleQuestionCsi(seq);
        i += 3;
      } else {
        // Meta key (Alt+x): echo it visibly so a leaked workbench shortcut shows up in tests.
        for (const c of `<M-${s[i + 1]}>`) key(c);
        i += 2;
      }
      continue;
    }
    const cp = s.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    i += ch.length;
    key(ch);
  }
}

process.stdin.setEncoding('utf8');
process.stdin.setRawMode?.(true);
process.stdin.on('data', feed);
process.stdin.resume();

out('\x1b[?2004h'); // bracketed paste on, like the real CLIs
const TRUST_MARK = '[[trust]]';
const banner = `FAKE AGENT ${sid.slice(0, 8)}${resumeId ? ` RESUMED ${resumeId}` : ''}\r\n`;
// The startup dialog comes before the input line, like the real CLIs.
out(initialPrompt?.startsWith(TRUST_MARK) ? banner : `${banner}> `);
hook('SessionStart', { source: resumeId ? 'resume' : 'startup' });
let trustPrompt = '';
if (initialPrompt?.startsWith(TRUST_MARK)) {
  // Startup folder-trust prompt: printed before any turn, so the server flags the session as blocked (startup).
  trustPrompt = initialPrompt.slice(TRUST_MARK.length).trim();
  mode = 'trust';
  out('Do you trust the files in this folder?\r\nPress Enter to continue');
} else if (initialPrompt) {
  setTimeout(() => {
    line = initialPrompt;
    out(line);
    submit();
  }, 300);
}
