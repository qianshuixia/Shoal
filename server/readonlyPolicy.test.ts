import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// @ts-expect-error plain JS module shipped next to the hook script
import { commandRefusal, decide } from '../hooks/readonly-policy.mjs';

const HOOKS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks');
const bash = (cmd: string): string | null => commandRefusal(cmd);
const ps = (cmd: string): string | null => commandRefusal(cmd, { powershell: true });

const claudeDecision = (tool_name: string, tool_input: unknown = {}): string =>
  decide('claude', { tool_name, tool_input }).hookSpecificOutput.permissionDecision;
const agyDecision = (name: string, args: unknown = {}, platform = 'win32'): string =>
  decide('agy', { toolCall: { name, args } }, platform).decision;

describe('read-only shell commands', () => {
  it.each([
    'git status --short',
    'git --no-pager diff HEAD~1 -- server/http.ts | head -50',
    'git -C ../other -c safe.directory=* log --oneline -5 && git show --stat HEAD',
    'git branch -a; git stash list; git worktree list; git remote -v',
    'cd /g/repo && rg -n "foo|bar" server 2>/dev/null | wc -l',
    "sed -n '10,40p' server/http.ts",
    'find . -name "*.ts" -newer package.json 2>&1 | sort -u',
    'cat "$HOME/notes.md" &>/dev/null; echo $?',
    'node --version', "printf '%s\\n' \"$HOME\"", 'rg "foo$" server', 'rg "a$|b" server', 'cat *.md', 'git show HEAD -- "*.ts"',
  ])('bash allows %s', cmd => expect(bash(cmd)).toBeNull());

  it.each([
    'echo hi > a.txt', 'echo hi >> a.txt', 'git diff > /tmp/x', 'cat a 2> err.log',
    'rm -rf x', 'touch x', 'cp a b', 'tee x', 'npm test', 'npx vitest run', 'node -e "1"', 'node x.mjs', 'bash -c "ls"',
    'ls && rm x', 'ls | xargs rm', 'ls\nrm x', 'ls & rm x',
    'echo $(rm x)', 'echo "$(rm x)"', 'echo `rm x`', 'cat <(rm x)', '(rm x)', '{ rm x; }', 'X=1 rm x', '$SHELL -c ls',
    "'rm' x", 'r\\m x', '/bin/rm x', './cat x',
    'find . -delete', 'find . -exec rm {} +', "sed -i 's/a/b/' x", "sed -n 'w out' x", 'sort -o x x', 'uniq a b',
    'git commit -m x', 'git add .', 'git checkout -- .', 'git stash', 'git stash drop', 'git branch new', 'git tag v1',
    'git -c alias.x=!rm x', 'git -c core.pager=evil log', 'git diff --output=x', 'git diff --outp=x', 'git log --ext-diff',
    'git grep -Oevil foo', 'git grep --open-files-in-pager=evil foo', 'git config user.name x', 'git remote add a b',
    'git worktree add x', 'rg --pre evil foo', 'rg --pre=evil foo', 'rg --hostname-bin=evil foo',
    '', 'echo "unterminated',
    // Assigning a variable that a later command expands into an option.
    'printf -v TMP -- --pre=sh ; rg $TMP x file', "printf '%n' TMP", 'printf -vTMP x', 'rg $TMP x', 'git show "$TMP"', 'find . $TMP x',
    // Substitutions hidden from a naive scan.
    'echo "$\\\n(touch x)"', "test -v 'a[$(touch x)]'", "printf -v 'a[$(touch x)0]' x", 'echo "$[1+1]"', 'echo a \\\r\nrm x',
    'git show *', 'sort [-]o', 'git show HEAD\u00a0--output=x', 'git show HEAD\u0085x',
  ])('bash refuses %j', cmd => expect(bash(cmd)).toBeTruthy());

  it.each([
    'Get-Content server/http.ts -TotalCount 40',
    'git diff --stat; Get-ChildItem hooks | Select-Object Name, Length',
    'Write-Output "=== LOG ==="; git log -n 6 --oneline 2>&1 | Select-Object -First 5',
    'rg -n "foo" server 2>$null',
    'Get-Content $env:TEMP/x.log',
    "rg --glob='*.ts' foo", "git show 'HEAD' -- 'a b.ts' 2>$null; git log 'x'|Select-Object -First 5", 'Get-Content -Path x -ErrorAction Stop',
  ])('PowerShell allows %s', cmd => expect(ps(cmd)).toBeNull());

  it.each([
    'Set-Content x y', 'Out-File x', '"a" > x', 'git diff > $env:TEMP/x', 'Remove-Item x', 'del x', 'npm test',
    'iex "rm x"', '& rm x', '. ./x.ps1', 'ls | % { rm $_ }', 'ls | ForEach-Object Delete', '(rm x)', '$x = 1', '[IO.File]::Delete("x")',
    '"$(rm x)"', 'echo `rm', "echo @'\nx\n'@", 'echo \u201cx\u201d', 'git --% diff', 'git diff "a"" --output=x"',
    "git log 'a\" --output=x \"b'", 'git diff a,--output=x', 'Start-Process x', 'cmd /c del x',
    // A closing quote ends the argument.
    "git diff 'HEAD'--output=x", 'git show "HEAD"--output=x', "rg 'x'--pre=evil f", "git grep 'a'-Oevil", "git log 'a''b'", 'git show ]--output=x', 'rg a ]--pre=x f',
    // Common parameters assign variables.
    'Write-Output --output=x -ov LASTEXITCODE > $null ; git show HEAD $LASTEXITCODE', 'git show $LASTEXITCODE', 'rg "$env:X" f',
    'echo x -OutVariable y', 'echo x -OutV:y', 'echo x -p y', 'gc x -PipelineVariable y', 'gc x -ev y', 'gc x -ErrorVar y',
    'git show HEAD\u0085--output=x',
  ])('PowerShell refuses %j', cmd => expect(ps(cmd)).toBeTruthy());
});

describe('read-only tool calls', () => {
  it('claude: reads and queries pass, writes and unknown tools do not', () => {
    for (const t of ['Read', 'Grep', 'Glob', 'WebFetch', 'mcp__context7__query-docs', 'mcp__fuxi-kb__kb_search']) {
      expect(claudeDecision(t), t).toBe('allow');
    }
    for (const t of ['Edit', 'Write', 'NotebookEdit', 'EnterWorktree', 'CronCreate', 'SomethingNew', '', 'mcp__fuxi-kb__kb_record',
      'mcp__x__get_and_delete', 'mcp__Playwright__browser_click']) {
      expect(claudeDecision(t), t).toBe('deny');
    }
    expect(claudeDecision('Bash', { command: 'git status' })).toBe('allow');
    expect(claudeDecision('Bash', { command: 'touch x' })).toBe('deny');
    expect(claudeDecision('Bash')).toBe('deny');
    expect(claudeDecision('PowerShell', { command: 'Set-Content x y' })).toBe('deny');
    expect(claudeDecision('Agent', { prompt: 'look' })).toBe('allow');
    expect(claudeDecision('Agent', { prompt: 'look', isolation: 'worktree' })).toBe('deny');
  });

  it('agy: reads are auto-approved, writes and branched subagents are denied', () => {
    for (const t of ['read_file', 'mcp_fast-tools_fast_search', 'mcp_fast-tools_read_files_batch', 'search_web']) {
      expect(agyDecision(t), t).toBe('auto_approve');
    }
    for (const t of ['edit_file', 'write_file', 'generate_image', 'mcp_fuxi-kb_kb_record', 'something_new', '']) {
      expect(agyDecision(t), t).toBe('deny');
    }
    expect(agyDecision('run_command', { CommandLine: 'git status --short' })).toBe('auto_approve');
    expect(agyDecision('run_command', { CommandLine: 'Set-Content x y' })).toBe('deny');
    expect(agyDecision('run_command', { CommandLine: 'Get-Content x' }, 'linux')).toBe('deny');
    expect(agyDecision('call_mcp_tool', { ServerName: 's', ToolName: 'kb_get' })).toBe('auto_approve');
    expect(agyDecision('call_mcp_tool', { ServerName: 's' })).toBe('deny');
    expect(agyDecision('invoke_subagent', { Subagents: [{ TypeName: 'research' }] })).toBe('auto_approve');
    expect(agyDecision('invoke_subagent', { Subagents: [{ Workspace: 'branch' }] })).toBe('deny');
    expect(agyDecision('invoke_subagent', { TypeName: 'research', Role: 'r', Prompt: 'p' })).toBe('auto_approve');
    expect(agyDecision('invoke_subagent', { TypeName: 'research', Prompt: 'p', Workspace: 'inherit' })).toBe('auto_approve');
    expect(agyDecision('invoke_subagent', { TypeName: 'research', Prompt: 'p', Workspace: 'share' })).toBe('deny');
    expect(agyDecision('invoke_subagent', { Subagents: 'x' })).toBe('deny');
    expect(agyDecision('manage_task', { Action: 'send_input' })).toBe('deny');
  });
});

describe('readonly-guard.mjs', () => {
  const run = (script: string, host: string, input: string) => {
    const r = spawnSync(process.execPath, [script, host], { input, encoding: 'utf8', timeout: 20_000 });
    expect(r.status).toBe(0);
    return JSON.parse(r.stdout);
  };
  const guard = path.join(HOOKS, 'readonly-guard.mjs');

  it('answers in the format of each CLI', () => {
    expect(run(guard, 'claude', JSON.stringify({ tool_name: 'Read', tool_input: {} })).hookSpecificOutput)
      .toMatchObject({ hookEventName: 'PreToolUse', permissionDecision: 'allow' });
    expect(run(guard, 'agy', JSON.stringify({ toolCall: { name: 'edit_file', args: {} } })).decision).toBe('deny');
  });

  it('denies when it cannot judge the call, because both CLIs let a call through when the hook fails', () => {
    expect(run(guard, 'claude', 'not json').hookSpecificOutput.permissionDecision).toBe('deny');
    expect(run(guard, 'agy', '').decision).toBe('deny');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-guard-'));
    try {
      // The policy module is missing next to the script.
      fs.copyFileSync(guard, path.join(dir, 'readonly-guard.mjs'));
      expect(run(path.join(dir, 'readonly-guard.mjs'), 'agy', '{}').decision).toBe('deny');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
