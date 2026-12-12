import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, isDeepAgent, piQuotaBucketForModel } from '../shared/protocol.ts';
import { extractPtyLiveFromLines } from '../shared/ptyLive.ts';
import { buildGenerator, buildLaunch, FULL_ACCESS, piResumeId, resolvePi, writeHookFiles } from './agents.ts';
import { lastReply } from './cards.ts';
import { discoverCliModels, parsePiModelsOutput } from './cliModels.ts';
import { buildCliTools, buildSafeProcessLaunch, isCmdBatchPath, unwrapNpmCmdShim } from './cliRegistry.ts';
import { applyPiOptimize, getPiOptimizeStatus, PiOptimizeError } from './piOptimize.ts';
import { detectLimit, parsePiProviderRateLimits } from './quota.ts';
import { inspectDeliveryScreen } from './sessions.ts';
import { getSlashCommands } from './slashCommands.ts';
import { parseTranscript } from './transcript.ts';
import { createUsage, parseUsageLine } from './usage.ts';
import { createUsageDetailAnalyzer } from './usageDetail.ts';
import { parseStreamBlocks } from './stream.ts';

const tmpDirs: string[] = [];
function mkTempDir(prefix = 'shoal-pi-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length) {
    try {
      fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
    } catch { /* ignore */ }
  }
});

const SAMPLE_PI_CMD = [
  '@ECHO off',
  'SETLOCAL',
  'SET "node=node"',
  '"%node%" "%~dp0pi-launcher.js" %*',
  'SET "pi_exit_code=%ERRORLEVEL%"',
  'IF "%pi_exit_code%"=="9009" (',
  '  IF "%node%"=="node" (',
  '    "%SystemRoot%\\System32\\where.exe" /Q node',
  '    IF ERRORLEVEL 1 GOTO node_missing',
  '  ) ELSE IF NOT EXIST "%node%" GOTO node_missing',
  ')',
  'EXIT /B %pi_exit_code%',
  ':node_missing',
  'ECHO Pi could not find Node.js. 1>&2',
  'EXIT /B %pi_exit_code%',
].join('\r\n');

const SAMPLE_PI_TRANSCRIPT = [
  JSON.stringify({ type: 'session', version: 3, id: 'pi-sess-1', timestamp: '2026-12-10T01:00:00.000Z', cwd: 'G:\\demo' }),
  JSON.stringify({ type: 'model_change', id: 'm1', parentId: null, timestamp: '2026-12-10T01:00:01.000Z', provider: 'google-ai-ultra', modelId: 'gemini-4-neon' }),
  JSON.stringify({
    type: 'message', id: 'sys1', parentId: 'm1', timestamp: '2026-12-10T01:00:02.000Z',
    message: { role: 'system', content: '', sections: { preamble: 'You are pi.' } },
    toolsAdded: [{ name: 'read', description: 'Read files' }],
  }),
  JSON.stringify({
    type: 'message', id: 'u1', parentId: 'sys1', timestamp: '2026-12-10T01:00:03.000Z',
    message: { role: 'user', content: [{ type: 'text', text: 'Inspect package.json' }] },
  }),
  JSON.stringify({
    type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-12-10T01:00:06.000Z',
    message: {
      role: 'assistant',
      provider: 'google-ai-ultra',
      model: 'gemini-4-neon',
      content: [
        { type: 'thinking', thinking: 'I should read package.json first.' },
        { type: 'toolCall', id: 'tc-1', name: 'read', arguments: { path: 'package.json' } },
      ],
      usage: { input: 2000, output: 80, cacheRead: 1000, cacheWrite: 0, reasoning: 40, totalTokens: 3080 },
      stopReason: 'toolUse',
      durationMs: 2500,
    },
  }),
  JSON.stringify({
    type: 'message', id: 'tr1', parentId: 'a1', timestamp: '2026-12-10T01:00:07.000Z',
    message: {
      role: 'toolResult',
      toolCallId: 'tc-1',
      toolName: 'read',
      content: [{ type: 'text', text: '{"name":"shoal"}' }],
      isError: false,
    },
  }),
  JSON.stringify({
    type: 'message', id: 'a2', parentId: 'tr1', timestamp: '2026-12-10T01:00:10.000Z',
    message: {
      role: 'assistant',
      provider: 'google-ai-ultra',
      model: 'gemini-4-neon',
      content: [{ type: 'text', text: 'The package name is shoal.' }],
      usage: { input: 2400, output: 30, cacheRead: 2100, cacheWrite: 0, reasoning: 0, totalTokens: 4530 },
      stopReason: 'stop',
      durationMs: 1800,
    },
  }),
].join('\n') + '\n';

describe('Pi CLI deep adaptation', () => {
  it('registers pi as a deep built-in CLI, resolves ~/.pi/agent/bin, and unwraps pi.cmd to pi-launcher.js', () => {
    expect(isDeepAgent('pi')).toBe(true);
    expect(FULL_ACCESS.pi).toBe('--approve');

    const home = mkTempDir('shoal-pi-home-');
    const binDir = path.join(home, '.pi', 'agent', 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const piCmdPath = path.join(binDir, 'pi.cmd');
    const piLauncherPath = path.join(binDir, 'pi-launcher.js');
    fs.writeFileSync(piCmdPath, SAMPLE_PI_CMD, 'utf8');
    fs.writeFileSync(piLauncherPath, 'console.log("1.9.0");\n', 'utf8');

    const resolved = resolvePi({ platform: 'win32', env: { PATH: '' }, home });
    expect(resolved).toBe(piCmdPath);
    expect(unwrapNpmCmdShim(piCmdPath)).toBe(piLauncherPath);
    expect(isCmdBatchPath(piCmdPath, 'win32')).toBe(false);

    const safe = buildSafeProcessLaunch(piCmdPath, ['--approve', '--', 'hello & world'], 'win32');
    expect(safe.file).toBe(process.execPath);
    expect(safe.args).toEqual([piLauncherPath, '--approve', '--', 'hello & world']);

    const tools = buildCliTools(DEFAULT_SETTINGS, { platform: 'win32', env: { PATH: '' }, home });
    const piTool = tools.find((t) => t.id === 'pi');
    expect(piTool).toBeDefined();
    expect(piTool).toMatchObject({
      id: 'pi',
      label: 'Pi',
      tier: 'deep',
      installed: true,
      usable: true,
      enabled: true,
      path: piCmdPath,
      fullAccessArgs: ['--approve'],
      promptArg: 'positional',
    });
  });

  it('builds pi launch args for full access, normal, readOnly, resume, model, thinking, instructions, and hooks extension', () => {
    const stateDir = mkTempDir('shoal-pi-state-');
    writeHookFiles(stateDir);
    const copiedExt = path.join(stateDir, 'bin', 'pi-extension.mjs');
    expect(fs.existsSync(copiedExt)).toBe(true);

    const full = buildLaunch({
      agent: 'pi',
      sessionId: 'sess-1',
      prompt: 'Fix bug',
      stateDir,
      model: 'google-ai-ultra/gemini-4-neon',
      reasoningEffort: 'high',
      instructions: 'Be concise.',
      cliMeta: { path: '/usr/local/bin/pi', command: 'pi', normalArgs: [], fullAccessArgs: ['--approve'], promptArg: 'positional' },
    });
    expect(full.nativeSessionId).toBeNull();
    expect(full.args).not.toContain('--session-id');
    expect(full.args).toContain('--tui-mode');
    expect(full.args[full.args.indexOf('--tui-mode') + 1]).toBe('regular');
    expect(full.args).toContain('-e');
    expect(full.args).toContain(copiedExt);
    expect(full.args).toContain('--approve');
    expect(full.args).toContain('--model');
    expect(full.args[full.args.indexOf('--model') + 1]).toBe('google-ai-ultra/gemini-4-neon');
    expect(full.args).toContain('--thinking');
    expect(full.args[full.args.indexOf('--thinking') + 1]).toBe('high');
    expect(full.args).toContain('--append-system-prompt');
    const instrFile = full.args[full.args.indexOf('--append-system-prompt') + 1];
    expect(fs.readFileSync(instrFile, 'utf8')).toContain('Be concise.');
    expect(full.args.slice(-2)).toEqual(['--', 'Fix bug']);

    const normal = buildLaunch({
      agent: 'pi',
      sessionId: 'sess-2',
      prompt: 'hi',
      stateDir,
      permissionMode: 'normal',
      reasoningEffort: 'none',
      cliMeta: { path: '/usr/local/bin/pi', command: 'pi', normalArgs: [], fullAccessArgs: ['--approve'], promptArg: 'positional' },
    });
    expect(normal.args).not.toContain('--approve');
    expect(normal.args[normal.args.indexOf('--thinking') + 1]).toBe('off');

    const ro = buildLaunch({
      agent: 'pi',
      sessionId: 'sess-3',
      prompt: 'Review',
      stateDir,
      readOnly: true,
      cliMeta: { path: '/usr/local/bin/pi', command: 'pi', normalArgs: [], fullAccessArgs: ['--approve'], promptArg: 'positional' },
    });
    expect(ro.args).toContain('--tools');
    expect(ro.args[ro.args.indexOf('--tools') + 1]).toBe('read,grep,find,ls');
    expect(ro.args).toContain('--no-approve');
    expect(ro.args).not.toContain('--approve');

    const resumed = buildLaunch({
      agent: 'pi',
      sessionId: 'sess-4',
      prompt: 'ignored',
      stateDir,
      resume: '/tmp/pi-session.jsonl',
      cliMeta: { path: '/usr/local/bin/pi', command: 'pi', normalArgs: [], fullAccessArgs: ['--approve'], promptArg: 'positional' },
    });
    expect(resumed.args.slice(0, 2)).toEqual(['--session', '/tmp/pi-session.jsonl']);
    expect(resumed.args).toContain('--tui-mode');
    expect(resumed.args[resumed.args.indexOf('--tui-mode') + 1]).toBe('regular');
    expect(resumed.args).not.toContain('ignored');

    const gen = buildGenerator('pi', 'Summarize', 'out.md');
    expect(gen).not.toBeNull();
    expect(gen!.args).toContain('-p');
    expect(gen!.args).toContain('--no-session');
    expect(gen!.stdin).toBe('Summarize');
  });

  it('parses pi --list-models output and discovers settings defaults', async () => {
    const piDir = mkTempDir('shoal-pi-cfg-');
    fs.writeFileSync(
      path.join(piDir, 'settings.json'),
      JSON.stringify({ defaultProvider: 'google-ai-ultra', defaultModel: 'gemini-4-neon', defaultThinkingLevel: 'medium' }),
    );
    const raw = [
      'provider         model                  context  max-out  thinking  images',
      'google-ai-ultra  gemini-4-neon          1.0M     65.5K    yes       yes   ',
      'google-ai-ultra  gemini-4-hydrogen      1.0M     65.5K    yes       yes   ',
      'openai           gpt-5-mini             400K     32K      no        no    ',
    ].join('\n');

    const parsed = parsePiModelsOutput(raw);
    expect(parsed.map((m) => m.slug)).toEqual([
      'google-ai-ultra/gemini-4-neon',
      'google-ai-ultra/gemini-4-hydrogen',
      'openai/gpt-5-mini',
    ]);
    expect(parsed[0].supportedEfforts).toContain('xhigh');
    expect(parsed[2].supportedEfforts).toBeUndefined();

    const cat = await discoverCliModels('pi', { env: { PI_CODING_AGENT_DIR: piDir }, piRunner: async () => raw });
    expect(cat.source).toBe('live');
    expect(cat.currentDefaultModel).toBe('google-ai-ultra/gemini-4-neon');
    expect(cat.currentDefaultEffort).toBe('medium');
    expect(cat.models).toHaveLength(3);
  });

  it('parses Pi JSONL across cards, transcript, usage, usageDetail, stream, resumeId, and slashCommands', () => {
    const dir = mkTempDir('shoal-pi-jsonl-');
    const transcriptFile = path.join(dir, '2026-12-10_pi-sess-1.jsonl');
    fs.writeFileSync(transcriptFile, SAMPLE_PI_TRANSCRIPT, 'utf8');

    expect(piResumeId('pi-sess-1', transcriptFile)).toBe(transcriptFile);
    expect(lastReply('pi', { transcript_path: transcriptFile })).toBe('The package name is shoal.');
    expect(lastReply('pi', { last_assistant_message: 'Direct hook reply', transcript_path: transcriptFile })).toBe('Direct hook reply');

    const turns = parseTranscript('pi', SAMPLE_PI_TRANSCRIPT);
    expect(turns.map((t) => t.role)).toEqual(['user', 'tool', 'assistant']);
    expect(turns[0].text).toBe('Inspect package.json');
    expect(turns[2].text).toBe('The package name is shoal.');

    const fileState = { offset: 0 };
    const hits = SAMPLE_PI_TRANSCRIPT.trim().split('\n')
      .map((l) => parseUsageLine(JSON.parse(l), fileState, transcriptFile))
      .filter((x): x is NonNullable<typeof x> => x !== null);
    expect(hits).toHaveLength(2);
    expect(hits[0].model).toBe('google-ai-ultra/gemini-4-neon');
    expect(hits[0].c).toMatchObject({ input: 2000, output: 80, cacheRead: 1000, reasoning: 40, requests: 1 });
    expect(hits[1].c).toMatchObject({ input: 2400, output: 30, cacheRead: 2100, requests: 1 });

    const stateDir = mkTempDir('shoal-pi-usage-');
    const t0 = Date.parse('2026-12-10T01:00:00.000Z');
    fs.writeFileSync(
      path.join(stateDir, 'events.jsonl'),
      JSON.stringify({ kind: 'hook', sessionId: 's-pi', agent: 'pi', event: 'UserPromptSubmit', at: t0, payload: { transcript_path: transcriptFile } }) + '\n',
      'utf8',
    );
    const usage = createUsage({
      stateDir,
      source: {
        projects: () => [{ id: 'p-pi', name: 'Demo', path: dir, createdAt: 0 }],
        tasks: () => [{ id: 't-pi', projectId: 'p-pi', title: 'Pi Task', titleAuto: false, prompt: '', color: '#8baeda', agent: 'pi', sessionId: 's-pi', createdAt: t0, phase: 'active', phaseSince: t0 }],
        sessions: () => [{ id: 's-pi', taskId: 't-pi', agent: 'pi', nativeSessionId: 'pi-sess-1', resumable: true, status: 'idle', statusSince: t0, startedAt: t0, exitCode: null, cols: 120, rows: 36, transcriptPath: transcriptFile }],
      },
      now: () => t0 + 30_000,
    });
    const analyzer = createUsageDetailAnalyzer(usage);
    const detail = analyzer.getDetail('t-pi', null, null);
    expect(detail).not.toBeNull();
    expect(detail!.steps).toHaveLength(2);
    expect(detail!.steps[0].tools[0]).toMatchObject({ name: 'read', status: 'ok' });
    expect(detail!.steps[1].assistantSummary).toContain('The package name is shoal.');
    expect(detail!.total.input).toBe(4400);
    expect(detail!.total.cacheRead).toBe(3100);
    expect(detail!.systemAssets).toHaveLength(1);
    expect(detail!.systemAssets[0].toolsCount).toBe(1);

    const blocks = parseStreamBlocks('pi', SAMPLE_PI_TRANSCRIPT);
    expect(blocks.some((b) => b.kind === 'user' && b.text === 'Inspect package.json')).toBe(true);
    expect(blocks.some((b) => b.kind === 'step' && b.tools.some((t) => t.name === 'read' && t.status === 'done'))).toBe(true);
    expect(blocks.some((b) => b.kind === 'assistant' && b.text.includes('The package name is shoal.'))).toBe(true);

    const cmds = getSlashCommands('pi', dir, { homeDir: dir, bypassCache: true });
    expect(cmds.commands.some((c) => c.name === 'compact')).toBe(true);
    expect(cmds.commands.some((c) => c.name === 'thinking')).toBe(true);
  });

  it('detects Pi rate limits, parses Anthropic/Codex provider headers, and maps Pi models to vendor quota buckets', () => {
    expect(piQuotaBucketForModel('anthropic/claude-opus-4-6')).toBe('claude');
    expect(piQuotaBucketForModel('openai-codex/gpt-5.4')).toBe('codex');
    expect(piQuotaBucketForModel('google-antigravity/gemini-4-neon')).toBe('agy');
    expect(piQuotaBucketForModel('google-ai-ultra/gemini-4-neon')).toBeNull();
    expect(piQuotaBucketForModel('deepseek/deepseek-reasoner')).toBeNull();

    const lim = detectLimit('pi', 'StopFailure', {
      error: '429 Too Many Requests: rate_limit exceeded',
      resets_at: 1800000000,
    });
    expect(lim).toEqual({
      message: '429 Too Many Requests: rate_limit exceeded',
      resetsAt: 1800000000 * 1000,
    });
    expect(detectLimit('pi', 'Stop', { last_assistant_message: "You've hit your 5h limit" })).toEqual({
      message: "You've hit your 5h limit",
      resetsAt: null,
    });
    expect(detectLimit('pi', 'StopFailure', { error: 'network_timeout' })).toBeNull();

    const anthropicParsed = parsePiProviderRateLimits({
      model: 'anthropic/claude-sonnet-4-6',
      provider_rate_limits: {
        'anthropic-ratelimit-unified-5h-utilization': '0.35',
        'anthropic-ratelimit-unified-5h-reset': '1800003600',
        'anthropic-ratelimit-unified-7d-utilization': '0.12',
        'anthropic-ratelimit-unified-7d-reset': '1800500000',
      },
    });
    expect(anthropicParsed?.targetAgent).toBe('claude');
    expect(anthropicParsed?.windows).toHaveLength(2);
    expect(anthropicParsed?.windows[0]).toMatchObject({ label: '5h', usedPercent: 35, pool: 'claude' });

    const codexParsed = parsePiProviderRateLimits({
      model: 'openai-codex/gpt-5.4',
      provider_rate_limits: {
        'x-codex-primary-used-percent': '48',
        'x-codex-primary-window-minutes': '300',
        'x-codex-primary-reset-at': '1800003600',
        'x-codex-plan-type': 'pro',
      },
    });
    expect(codexParsed?.targetAgent).toBe('codex');
    expect(codexParsed?.plan).toBe('pro');
    expect(codexParsed?.windows[0]).toMatchObject({ label: '5h', usedPercent: 48, pool: 'codex' });
  });

  it('inspects Pi TUI delivery screen (editor rules, prompt text, busy spinner, menu) and strips Pi footer chrome', () => {
    const idleLines = [
      'Here is the analysis.',
      '────────────────────────────────────────',
      'Inspect package.json and fix bug',
      '────────────────────────────────────────',
      '~/project (main)',
      '↑1.2k ↓340 R5.0k $0.012 18.4%/200k (auto)  anthropic/claude-sonnet-4-6 • medium',
    ];
    const idle = inspectDeliveryScreen('pi', idleLines);
    expect(idle.promptRow).toBe(2);
    expect(idle.promptText).toBe('Inspect package.json and fix bug');
    expect(idle.busy).toBe(false);
    expect(idle.menu).toBe(false);

    const busyLines = [
      '⠋ Working... (esc to interrupt)',
      '────────────────────────────────────────',
      '',
      '────────────────────────────────────────',
      '~/project (main)',
    ];
    expect(inspectDeliveryScreen('pi', busyLines).busy).toBe(true);

    const menuLines = [
      'Select model:',
      '  1. claude-sonnet-4-6',
      'Esc to cancel · Enter to select',
    ];
    expect(inspectDeliveryScreen('pi', menuLines).menu).toBe(true);

    const live = extractPtyLiveFromLines('pi', [
      { text: 'Investigating the build failure.', muted: false, startRow: 0 },
      { text: '────────────────────────────────────────', muted: true, startRow: 1 },
      { text: '↑1.2k ↓340 R5.0k $0.012 18.4%/200k (auto)', muted: true, startRow: 2 },
      { text: 'ctrl+c to clear', muted: true, startRow: 3 },
    ]);
    expect(live.answerText).toBe('Investigating the build failure.');
  });

  it('applies Pi one-click optimization non-destructively with backup and corrupt-JSON protection', () => {
    const dir = mkTempDir('shoal-pi-opt-');
    const prevEnv = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = dir;
    try {
      fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ theme: 'dark', defaultProvider: 'anthropic' }, null, 2), 'utf8');
      fs.writeFileSync(path.join(dir, 'APPEND_SYSTEM.md'), 'Custom user rule.\n', 'utf8');

      const before = getPiOptimizeStatus();
      expect(before.optimized).toBe(false);

      const after = applyPiOptimize();
      expect(after.optimized).toBe(true);
      expect(after.cliSettings).toMatchObject({
        optimized: true,
        cacheWarming: 'idle',
        compactionEnabled: true,
        retryEnabled: true,
        quietStartup: true,
      });
      expect(after.outputRule.optimized).toBe(true);
      expect(after.outputRule.source).toBe('append_system');
      expect(fs.existsSync(path.join(dir, 'settings.json.shoal.bak'))).toBe(true);
      expect(fs.existsSync(path.join(dir, 'APPEND_SYSTEM.md.shoal.bak'))).toBe(true);

      const savedSettings = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
      expect(savedSettings.theme).toBe('dark');
      expect(savedSettings.defaultProvider).toBe('anthropic');
      expect(savedSettings.cacheWarming).toBe('idle');

      const savedAppend = fs.readFileSync(path.join(dir, 'APPEND_SYSTEM.md'), 'utf8');
      expect(savedAppend).toContain('Custom user rule.');
      expect(savedAppend).toContain('终端清爽排版规范');

      // Corrupt JSON should abort without overwriting
      fs.writeFileSync(path.join(dir, 'settings.json'), '{broken json', 'utf8');
      expect(() => applyPiOptimize()).toThrow(PiOptimizeError);
    } finally {
      if (prevEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevEnv;
    }
  });
});
