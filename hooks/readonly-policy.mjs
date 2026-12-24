// What a delegated reviewer / advisor (`shoal delegate --review | --plan`) may do in CLIs that have no read-only
// sandbox of their own (Claude Code, Antigravity). Everything not known to be read-only is refused, so a new tool or an
// unusual shell construct fails closed. Codex uses its own `-s read-only` sandbox and Pi its `--tools` list instead.

class Refused extends Error {}
const refuse = why => { throw new Refused(why); };

const CLAUDE_TOOLS = new Set([
  'Read', 'Grep', 'Glob', 'LS', 'WebFetch', 'WebSearch', 'ToolSearch', 'Skill', 'TodoWrite', 'AskUserQuestion',
  'TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate', 'TaskOutput', 'TaskStop', 'BashOutput',
  'ListMcpResourcesTool', 'ReadMcpResourceTool', 'ReadMcpResourceDirTool', 'ReportFindings', 'StructuredOutput',
]);
const AGY_TOOLS = new Set([
  'read_file', 'read_files_batch', 'search_web', 'list_resources', 'read_resource', 'update_steps', 'ask_question',
  'send_message', 'define_subagent', 'manage_subagents',
]);

const MCP_READ = /(^|_)(search|get|list|read|fetch|resolve|lookup|catalog|find|describe|show|glob|tree|query_docs)(_|$)/;
const MCP_WRITE = /(^|_)(create|update|delete|remove|write|edit|set|add|post|put|send|submit|record|feedback|execute|exec|run|click|type|fill|press|upload|insert|apply|move|copy|rename|trash|share|deploy|publish|generate|start|stop|kill|cancel|save|reply|forward|label|navigate|evaluate|install|replace)(_|$)/;

function mcpReadOnly(tool) {
  const words = String(tool).replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[^A-Za-z0-9]+/g, '_').toLowerCase();
  return MCP_READ.test(words) && !MCP_WRITE.test(words);
}

// Commands that only read, whatever their arguments.
const POSIX_READERS = new Set([
  'cat', 'head', 'tail', 'wc', 'ls', 'pwd', 'cd', 'echo', 'printf', 'cut', 'tr', 'nl', 'tac', 'od', 'comm', 'paste',
  'stat', 'du', 'df', 'basename', 'dirname', 'realpath', 'readlink', 'diff', 'cmp', 'grep', 'egrep', 'fgrep', 'jq',
  'which', 'test', 'true', 'false', 'sleep', 'uname', 'whoami', 'cygpath', 'sha256sum', 'sha1sum', 'md5sum',
]);
const PS_READERS = new Set([
  'get-content', 'gc', 'cat', 'type', 'get-childitem', 'gci', 'ls', 'dir', 'get-item', 'gi', 'get-location', 'gl', 'pwd',
  'set-location', 'sl', 'cd', 'select-string', 'sls', 'select-object', 'select', 'sort-object', 'sort', 'measure-object',
  'measure', 'group-object', 'group', 'where-object', 'where', 'compare-object', 'compare', 'diff', 'format-table', 'ft',
  'format-list', 'fl', 'out-string', 'write-output', 'write-host', 'echo', 'test-path', 'resolve-path', 'split-path',
  'join-path', 'get-filehash', 'get-command', 'gcm', 'convertfrom-json', 'convertto-json', 'start-sleep', 'sleep', 'whoami',
]);
const VERSION_ONLY = new Set(['node', 'npm', 'npx', 'pnpm', 'python', 'python3', 'tsc', 'claude', 'codex', 'agy']);
const NATIVE = new Set(['git', 'rg']);
// Commands judged by their options. An argument whose real value is unknown here (a variable, a leading wildcard) could
// turn out to be a refused option.
const OPTION_CHECKED = new Set(['git', 'rg', 'find', 'sed', 'sort', 'uniq', 'date']);
// Common parameters that make any cmdlet assign a variable. PowerShell accepts unambiguous prefixes.
const PS_ASSIGN = ['outvariable', 'pipelinevariable', 'errorvariable', 'warningvariable', 'informationvariable'];
const assignsVariable = arg => {
  const name = /^-([a-z]+)(:|$)/i.exec(arg)?.[1].toLowerCase();
  return !!name && (/^(ov|pv|ev|wv|iv)$/.test(name) || PS_ASSIGN.some(p => p.startsWith(name)));
};

const GIT_READERS = new Set([
  'status', 'diff', 'log', 'show', 'blame', 'grep', 'ls-files', 'ls-tree', 'cat-file', 'rev-parse', 'rev-list', 'shortlog',
  'describe', 'merge-base', 'name-rev', 'diff-tree', 'diff-index', 'diff-files', 'for-each-ref', 'show-ref', 'check-ignore',
  'count-objects', 'cherry', 'range-diff', 'whatchanged',
]);
const GIT_SAFE_CONFIG = /^(core\.quotepath|safe\.directory|color\.ui)=/i;

function checkGit(args) {
  let i = 0;
  for (; i < args.length && args[i].startsWith('-'); i++) {
    const a = args[i];
    if (a === '-C') i++;
    else if (a === '-c') { if (!GIT_SAFE_CONFIG.test(args[++i] ?? '')) refuse('git -c 只允许 core.quotepath / safe.directory / color.ui'); }
    else if (!['--no-pager', '-P', '--no-optional-locks', '--literal-pathspecs', '--version'].includes(a)) refuse(`git 全局参数 ${a}`);
  }
  const sub = args[i];
  const rest = args.slice(i + 1);
  if (sub === undefined) return;
  // git accepts unique abbreviations of long options, so `--outp=x` also writes a file.
  const bad = rest.find(a => /^--ou(?!rs$)/.test(a) || /^--o(=|$)/.test(a) || /^--ext/.test(a));
  if (bad) refuse(`git ${sub} ${bad}`);
  if (sub === 'grep' && rest.some(a => /^-[A-Za-z0-9]*O/.test(a) || /^--op/.test(a))) refuse('git grep 打开外部程序');
  if (GIT_READERS.has(sub)) return;
  const only = re => rest.every(a => re.test(a));
  if (sub === 'branch' && only(/^(-[arv]+|--(all|remotes|list|verbose|show-current))$/)) return;
  if (sub === 'tag' && (rest.length === 0 || (/^(-l|--list)$/.test(rest[0]) && rest.slice(1).every(a => !a.startsWith('-'))))) return;
  if (sub === 'remote' && (only(/^(-v|--verbose)$/) || rest[0] === 'get-url')) return;
  if (sub === 'stash' && (rest[0] === 'list' || rest[0] === 'show')) return;
  if (sub === 'worktree' && rest[0] === 'list') return;
  if (sub === 'config' && /^(--get|--get-all|--get-regexp|--list|-l)$/.test(rest[0] ?? '') && rest.slice(1).every(a => !a.startsWith('-'))) return;
  refuse(`git ${sub} 不在只读名单`);
}

function checkSegment(tokens, ps) {
  const name = tokens[0].text.toLowerCase().replace(/^(git|rg)\.exe$/, '$1');
  const args = tokens.slice(1).map(t => t.text);
  // Windows PowerShell re-quotes arguments for native programs without escaping, so an embedded quote or a trailing
  // backslash next to a space can turn one argument into several.
  if (ps && NATIVE.has(name) && args.some(a => a.includes('"') || (/\s/.test(a) && a.endsWith('\\')))) refuse('PowerShell 传给外部程序的参数含双引号');
  const known = ps ? NATIVE : OPTION_CHECKED;
  if (known.has(name) && tokens.slice(1).some(t => t.variable)) refuse(`${name} 的参数含变量，请直接写实际值`);
  if (known.has(name) && tokens.slice(1).some(t => t.glob)) refuse(`${name} 的参数以通配符开头，请加引号或写成 ./*`);
  if (name === 'git') return checkGit(args);
  if (name === 'rg') {
    if (args.some(a => /^--(pre|hostname-bin)(=|$)/.test(a))) refuse('rg 调用外部程序');
    return;
  }
  if (VERSION_ONLY.has(name) && args.length === 1 && /^(--version|-v|-V)$/.test(args[0])) return;
  if (ps && PS_READERS.has(name)) {
    const bad = args.find(assignsVariable);
    if (bad) refuse(`参数 ${bad} 会给变量赋值`);
    return;
  }
  // Bash runs a substitution inside the subscript of a variable name, even a single-quoted one: test -v 'a[$(cmd)]'.
  if (name === 'printf' && ((args[0]?.startsWith('-') && args[0] !== '--') || /%[^%a-z]*[hlqjzt]*n/i.test(args[args[0] === '--' ? 1 : 0] ?? ''))) refuse('printf 给变量赋值');
  if (name === 'test' && args.some(a => a === '-v' || a === '-R')) refuse('test -v / -R');
  if (!ps && POSIX_READERS.has(name)) return;
  if (!ps) {
    if (name === 'find') {
      const bad = args.find(a => /^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/.test(a));
      if (bad) refuse(`find ${bad}`);
      return;
    }
    if (name === 'sed' && args[0] === '-n' && /^(\d+(,(\d+|\$))?p;?)+$/.test(args[1] ?? '') && args.slice(2).every(a => !a.startsWith('-'))) return;
    if (name === 'sort' && args.every(a => !a.startsWith('-') || /^-([bdfghinrsuzMRV]+|[kt].*)$/.test(a))) return;
    if (name === 'uniq' && args.every(a => /^-[cdiu]+$/.test(a))) return;
    if (name === 'date' && args.every(a => /^(\+|-u$|-R$|-I)/.test(a))) return;
  }
  refuse(`命令 ${tokens[0].text.slice(0, 60)} 不在只读名单`);
}

const POSIX_VAR = /^\$(HOME|PWD|USERPROFILE|TEMP|TMP|\?)(?![A-Za-z0-9_])/;
// Inside double quotes any variable is expanded, not only the ones above.
const QUOTED_VAR = /^\$[\p{L}\p{N}_?!$#@*^:-]/u;
const PS_VAR = /^\$(env:[A-Za-z_]\w*|HOME|PWD|LASTEXITCODE|null)(?![A-Za-z0-9_:([])/i;

// Splits a command line into simple commands. Only plain words, quotes, `;`, `&&`, `||`, `|`, newlines and output thrown
// away (`2>/dev/null`, `2>&1`) are understood; substitutions, blocks, assignments and other redirections are refused.
function parse(cmd, ps) {
  if (cmd.includes('\0')) refuse('命令含空字符');
  // PowerShell treats typographic quotes as quotes.
  if (ps && /[\u2018-\u201f]/.test(cmd)) refuse('PowerShell 命令含弯引号');
  if (!ps && cmd.includes('\\\r')) refuse('反斜杠后是回车符');
  const src = cmd.replace(/\r\n?/g, '\n');
  const segments = [];
  let tokens = [];
  let cur = null;
  const endToken = () => { if (cur) tokens.push(cur); cur = null; };
  const endSegment = () => { endToken(); if (tokens.length) segments.push(tokens); tokens = []; };
  const add = (text, quoted = false) => { cur ??= { text: '', quoted: false, variable: false, glob: false }; cur.text += text; cur.quoted ||= quoted; };
  // In PowerShell an argument that starts with a quote ends at the closing one: `'HEAD'--output=x` is two arguments.
  const endQuote = i => { if (ps && i + 1 < src.length && !/[\s;|&,>]/.test(src[i + 1])) refuse('PowerShell 引号后紧跟其他内容'); };
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    const rest = src.slice(i);
    if (c === "'") {
      const end = src.indexOf("'", i + 1);
      if (end < 0) refuse('引号不成对');
      add(src.slice(i + 1, end), true);
      i = end;
      endQuote(i);
    } else if (c === '"') {
      add('', true);
      for (i++; ; i++) {
        if (i >= src.length) refuse('引号不成对');
        const d = src[i];
        if (d === '"') break;
        if (d === '`') refuse('命令含反引号');
        if (d === '$' && (src[i + 1] === '(' || src[i + 1] === '{' || (!ps && src[i + 1] === '['))) refuse('命令含 $( )、${ } 或 $[ ]');
        if (d === '$' && QUOTED_VAR.test(src.slice(i, i + 3))) cur.variable = true;
        if (!ps && d === '\\' && i + 1 < src.length) {
          const next = src[++i];
          // Bash removes these two characters first, so `$\<newline>(` starts a substitution.
          if (next === '\n') refuse('双引号内用反斜杠续行');
          add('"\\$`'.includes(next) ? next : `\\${next}`, true);
        } else add(d, true);
      }
      endQuote(i);
    } else if (c === '\n' || c === ';') endSegment();
    else if (c === ' ' || c === '\t') endToken();
    // The two shells disagree with JavaScript, and with each other, on which of these separate arguments.
    else if (/[\s\x00-\x1f\x7f-\x9f\u180e\u200b-\u200f\u2060-\u2064]/.test(c)) refuse('引号外有特殊空白或控制字符');
    else if (c === '|') { endSegment(); if (src[i + 1] === '|') i++; }
    else if (c === '&') {
      if (src[i + 1] === '&') { endSegment(); i++; continue; }
      const m = ps ? null : /^&>>?\s*\/dev\/null(?=[\s;|&]|$)/.exec(rest);
      if (!m) refuse('命令含 &（后台或调用运算符）');
      endToken();
      i += m[0].length - 1;
    } else if (c === '>') {
      const m = (ps ? /^>(?:>?\s*\$null|&1)(?=[\s;|&]|$)/i : /^>(?:>?\s*\/dev\/null|&[12])(?=[\s;|&]|$)/).exec(rest);
      if (!m) refuse('命令含写文件的重定向');
      if (cur && !cur.quoted && /^[0-9*]$/.test(cur.text)) cur = null;
      endToken();
      i += m[0].length - 1;
    } else if (c === '$') {
      const m = (ps ? PS_VAR : POSIX_VAR).exec(rest);
      if (!m) refuse('命令含变量或表达式');
      add(m[0]);
      cur.variable = true;
      i += m[0].length - 1;
    } else if ('<`(){}'.includes(c)) refuse(`命令含 ${c}`);
    else if (c === '#' && !cur) refuse('命令含注释');
    else if (!ps && c === '\\') {
      if (i + 1 >= src.length) refuse('命令以反斜杠结尾');
      if (src[++i] !== '\n') add(src[i], true);
    } else if (ps && c === ',') endToken(); // array elements reach a native program as separate arguments
    else if (ps && c === '@' && (!cur || /['"]/.test(src[i + 1] ?? ''))) refuse('命令含 PowerShell 表达式');
    else if (ps && /[\u2013-\u2015]/.test(c)) refuse('命令含非 ASCII 连字符');
    // A leading `]` is a word of its own: `]--output=x` is two arguments.
    else if (ps && c === ']' && !cur) refuse('PowerShell 参数以 ] 开头');
    else {
      const leading = !cur;
      add(c);
      if (leading && '*?['.includes(c)) cur.glob = true;
    }
    if (ps && cur?.text === '--%') refuse('命令含 --%');
  }
  endSegment();
  return segments;
}

// null when the command only reads, otherwise the reason it is refused.
export function commandRefusal(cmd, { powershell = false } = {}) {
  try {
    if (typeof cmd !== 'string' || !cmd.trim()) refuse('没有拿到命令内容');
    for (const tokens of parse(cmd, powershell)) checkSegment(tokens, powershell);
    return null;
  } catch (e) {
    if (e instanceof Refused) return e.message;
    throw e;
  }
}

function toolRefusal(host, name, input, platform) {
  if (host === 'claude') {
    if (CLAUDE_TOOLS.has(name)) return null;
    if (name === 'Bash') return commandRefusal(input.command);
    if (name === 'PowerShell') return commandRefusal(input.command, { powershell: true });
    // Subagents run under the same hook; an isolated one would leave a worktree or a cloud session behind.
    if (name === 'Agent' || name === 'Task') return input.isolation ? '子代理不能使用 isolation' : null;
    const mcp = /^mcp__.+?__(.+)$/.exec(name);
    if (mcp) return mcpReadOnly(mcp[1]) ? null : `MCP 工具 ${name} 不是只读查询`;
  } else if (host === 'agy') {
    if (AGY_TOOLS.has(name)) return null;
    if (name === 'run_command') return commandRefusal(input.CommandLine, { powershell: platform === 'win32' });
    if (name === 'manage_task') return ['list', 'status', 'kill'].includes(input.Action) ? null : 'manage_task 只允许 list / status / kill';
    if (name === 'invoke_subagent') {
      // agy 1.6 sends one subagent as flat arguments; its docs also show a `Subagents` list.
      const specs = [input, ...(input.Subagents === undefined ? [] : [input.Subagents].flat())];
      return specs.every(s => s && typeof s === 'object' && (!s.Workspace || s.Workspace === 'inherit')) ? null : '子代理只能使用当前工作区';
    }
    const mcp = name === 'call_mcp_tool' ? input.ToolName : /^mcp_[^_]+_(.+)$/.exec(name)?.[1];
    if (mcp) return mcpReadOnly(mcp) ? null : `MCP 工具 ${mcp} 不是只读查询`;
  }
  return `工具 ${name || '（未知）'} 不在只读名单`;
}

// The hook's stdout for one PreToolUse payload.
export function decide(host, payload, platform = process.platform) {
  const name = String((host === 'agy' ? payload?.toolCall?.name : payload?.tool_name) ?? '');
  const input = (host === 'agy' ? payload?.toolCall?.args : payload?.tool_input) ?? {};
  const why = toolRefusal(host, name, input, platform);
  return why === null ? allowOutput(host) : denyOutput(host, why);
}

// Without its skip-permissions flag the CLI would stop at a prompt nobody watches, so allowed calls are approved here.
function allowOutput(host) {
  return host === 'agy'
    ? { decision: 'auto_approve' }
    : { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } };
}

function denyOutput(host, why) {
  const reason = `Shoal 只读评审已拦截：${why}。不要换写法绕过；可用读文件、搜索和 git status/diff/log/show 等简单只读命令，需要修改或运行测试的写进回复，由主任务处理。`;
  return host === 'agy'
    ? { decision: 'deny', reason }
    : { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
}
