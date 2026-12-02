import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isValidModelForAgent, isValidReasoningEffort } from '../shared/protocol.ts';
import { buildLaunch } from './agents.ts';
import { clearCliModelCache, discoverCliModels, parseAgyModelsOutput } from './cliModels.ts';

const tempDirs: string[] = [];
function mkTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-climodels-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  clearCliModelCache();
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('CLI model catalog & reasoning effort', () => {
  it('validates provider-prefixed model slugs and reasoning efforts safely', () => {
    expect(isValidModelForAgent('codex', 'codeplan-fast/gpt-6.2-sol')).toBe(true);
    expect(isValidModelForAgent('codex', 'auto/gpt-6-astra')).toBe(true);
    expect(isValidModelForAgent('codex', '../escape')).toBe(false);
    expect(isValidModelForAgent('codex', 'bad model with space')).toBe(false);
    expect(isValidModelForAgent('agy', 'gemini-3.8-flash-high')).toBe(false);
    expect(isValidModelForAgent('agy', 'gemini-4-neon-high')).toBe(true);
    expect(isValidReasoningEffort('xhigh')).toBe(true);
    expect(isValidReasoningEffort('ultra')).toBe(true);
    expect(isValidReasoningEffort('')).toBe(true);
    expect(isValidReasoningEffort('turbo')).toBe(false);
  });

  it('discovers Codex catalog from config.toml model_catalog_json + models_cache.json with per-model efforts', async () => {
    const codexHome = mkTempDir();
    fs.writeFileSync(
      path.join(codexHome, 'config.toml'),
      [
        'model_provider = "magpie"',
        'model = "codeplan-fast/gpt-6.2-sol"',
        'model_reasoning_effort = "xhigh"',
        'model_catalog_json = "magpie-models.json"',
        '[projects."C:/foo"]',
        'model = "should-be-ignored"',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(codexHome, 'magpie-models.json'),
      JSON.stringify({
        models: [
          {
            slug: 'codeplan-fast/gpt-6.2-sol',
            display_name: 'GPT-6.2 Sol · codeplan-fast',
            default_reasoning_level: 'xhigh',
            supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }, { effort: 'max' }],
          },
          {
            slug: 'auto/deepseek-v4.1-flash',
            display_name: 'DeepSeek V4.1 Flash',
            default_reasoning_level: 'max',
            supported_reasoning_levels: [{ effort: 'none' }, { effort: 'low' }, { effort: 'max' }, { effort: 'ultra' }],
          },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(codexHome, 'models_cache.json'),
      JSON.stringify({
        models: [
          { slug: 'gpt-6-luna', display_name: 'GPT-6-Luna', visibility: 'list', default_reasoning_level: 'medium', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }] },
          { slug: 'hidden-model', display_name: 'Hidden', visibility: 'hide', default_reasoning_level: 'low', supported_reasoning_levels: [{ effort: 'low' }] },
        ],
      }),
    );

    const cat = await discoverCliModels('codex', { env: { CODEX_HOME: codexHome } });
    expect(cat.source).toBe('config');
    expect(cat.currentDefaultModel).toBe('codeplan-fast/gpt-6.2-sol');
    expect(cat.currentDefaultEffort).toBe('xhigh');
    expect(cat.supportsEffort).toBe(true);
    const slugs = cat.models.map((m) => m.slug);
    expect(slugs).toEqual(['codeplan-fast/gpt-6.2-sol', 'auto/deepseek-v4.1-flash', 'gpt-6-luna']);
    expect(cat.models[1].supportedEfforts).toEqual(['none', 'low', 'max', 'ultra']);
  });

  it('discovers Claude configured models from settings.json plus built-in aliases', async () => {
    const claudeDir = mkTempDir();
    fs.writeFileSync(
      path.join(claudeDir, 'settings.json'),
      JSON.stringify({
        modelSettings: {
          'claude-opus-5-5': { effortLevel: 'medium' },
          'claude-sonnet-5-5': { effortLevel: 'high' },
        },
      }),
    );
    const cat = await discoverCliModels('claude', { env: { CLAUDE_CONFIG_DIR: claudeDir } });
    expect(cat.source).toBe('config');
    expect(cat.supportsEffort).toBe(true);
    expect(cat.supportedEfforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(cat.models.map((m) => m.slug)).toContain('claude-opus-5-5');
    expect(cat.models.map((m) => m.slug)).toContain('opus');
    expect(cat.models.find((m) => m.slug === 'claude-opus-5-5')?.defaultEffort).toBe('medium');
  });

  it('parses live agy models output, skips deprecated 3.8-flash, and marks baked-in tier', async () => {
    const agyDir = mkTempDir();
    fs.writeFileSync(path.join(agyDir, 'settings.json'), JSON.stringify({ model: 'Gemini 4 Neon (High)' }));
    const raw = [
      'Fetching available models...',
      'gemini-4-neon-high\tGemini 4 Neon (High)',
      'gemini-3.8-flash-high\tDeprecated Flash',
      'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
      'claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)',
    ].join('\n');
    expect(parseAgyModelsOutput(raw).map((m) => m.slug)).toEqual([
      'gemini-4-neon-high',
      'gemini-pro-orchestrator-neon',
      'claude-opus-5-5-medium',
    ]);
    const cat = await discoverCliModels('agy', { env: { AGY_CONFIG_DIR: agyDir }, agyRunner: async () => raw });
    expect(cat.source).toBe('live');
    expect(cat.currentDefaultModel).toBe('Gemini 4 Neon (High)');
    expect(cat.models[0].effortBakedIn).toBe(true);
    expect(cat.models[0].defaultEffort).toBe('high');
    expect(cat.models[1].effortBakedIn).toBeUndefined();
  });

  it('passes model and reasoningEffort flags cleanly in buildLaunch for claude, codex, and agy', () => {
    const stateDir = mkTempDir();
    const claudeLaunch = buildLaunch({
      agent: 'claude', sessionId: 's1', prompt: 'hi', stateDir,
      model: 'claude-opus-5-5', reasoningEffort: 'xhigh',
    });
    expect(claudeLaunch.args).toContain('--model');
    expect(claudeLaunch.args[claudeLaunch.args.indexOf('--model') + 1]).toBe('claude-opus-5-5');
    expect(claudeLaunch.args).toContain('--effort');
    expect(claudeLaunch.args[claudeLaunch.args.indexOf('--effort') + 1]).toBe('xhigh');

    const codexLaunch = buildLaunch({
      agent: 'codex', sessionId: 's2', prompt: 'hi', stateDir,
      model: 'codeplan-fast/gpt-6.2-sol', reasoningEffort: 'ultra',
    });
    expect(codexLaunch.args).toContain('-m');
    expect(codexLaunch.args[codexLaunch.args.indexOf('-m') + 1]).toBe('codeplan-fast/gpt-6.2-sol');
    expect(codexLaunch.args).toContain('model_reasoning_effort="ultra"');

    const agyLaunch = buildLaunch({
      agent: 'agy', sessionId: 's3', prompt: 'hi', stateDir,
      model: 'gemini-4-neon-high', reasoningEffort: 'max',
    });
    expect(agyLaunch.args).toContain('--model');
    expect(agyLaunch.args[agyLaunch.args.indexOf('--model') + 1]).toBe('gemini-4-neon-high');
    expect(agyLaunch.args).toContain('--effort');
    expect(agyLaunch.args[agyLaunch.args.indexOf('--effort') + 1]).toBe('max');
  });
});
