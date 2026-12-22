import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isSingleLineSlashCommand, parseSlashCommand } from '../shared/protocol.ts';
import { clearSlashCommandsCache, getSlashCommands, parseMarkdownCommandMeta } from './slashCommands.ts';

const tmpDirs: string[] = [];

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

afterEach(() => {
  clearSlashCommandsCache();
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('parseSlashCommand / isSingleLineSlashCommand', () => {
  it('parses single-line slash commands with optional args and namespaces', () => {
    expect(parseSlashCommand('/compact')).toEqual({ name: 'compact', args: '', raw: '/compact' });
    expect(parseSlashCommand('  /plan  refactor auth  ')).toEqual({
      name: 'plan',
      args: 'refactor auth',
      raw: '/plan  refactor auth',
    });
    expect(parseSlashCommand('/prompts:review PR #12')).toEqual({
      name: 'prompts:review',
      args: 'PR #12',
      raw: '/prompts:review PR #12',
    });
  });

  it('rejects regular text, multiline inputs, and POSIX file paths', () => {
    expect(isSingleLineSlashCommand('hello world')).toBe(false);
    expect(isSingleLineSlashCommand('/compact\nsecond line')).toBe(false);
    expect(isSingleLineSlashCommand('/Users/bob/project/shot.png')).toBe(false);
    expect(isSingleLineSlashCommand('/')).toBe(false);
  });
});

describe('parseMarkdownCommandMeta', () => {
  it('extracts YAML frontmatter name, description, and argument-hint', () => {
    const md = [
      '---',
      'name: deploy-check',
      'description: "Run pre-deploy checklist"',
      'argument-hint: "<env>"',
      '---',
      '# Ignored heading',
    ].join('\n');
    expect(parseMarkdownCommandMeta(md)).toEqual({
      name: 'deploy-check',
      description: 'Run pre-deploy checklist',
      argHint: '<env>',
    });
  });

  it('falls back to first non-empty content line when frontmatter is absent', () => {
    expect(parseMarkdownCommandMeta('\n# Release Notes\nGenerate changelog from git log')).toEqual({
      description: 'Release Notes',
    });
  });
});

describe('getSlashCommands', () => {
  it('discovers Claude builtins, project/user commands (nested : syntax), and skills', () => {
    const home = mkTmp('shoal-slash-home-');
    const proj = mkTmp('shoal-slash-proj-');

    writeFile(path.join(proj, '.claude', 'commands', 'ops', 'release.md'), '---\ndescription: Publish release\nargument-hint: "<tag>"\n---\n');
    writeFile(path.join(home, '.claude', 'commands', 'daily.md'), '# Daily standup summary\n');
    writeFile(path.join(home, '.agents', 'skills', 'code-audit', 'SKILL.md'), '---\nname: code-audit\ndescription: Audit diff for bugs\n---\n');

    const res = getSlashCommands('claude', proj, { homeDir: home, bypassCache: true });
    expect(res.agent).toBe('claude');
    expect(res.commands.find((c) => c.name === 'compact')?.behavior).toBe('control');
    expect(res.commands.find((c) => c.name === 'model')?.behavior).toBe('terminal');
    expect(res.commands.find((c) => c.name === 'ops:release')).toMatchObject({
      source: 'project',
      behavior: 'chat',
      description: 'Publish release',
      argHint: '<tag>',
    });
    expect(res.commands.find((c) => c.name === 'daily')).toMatchObject({
      source: 'user',
      description: 'Daily standup summary',
    });
    expect(res.commands.find((c) => c.name === 'code-audit')).toMatchObject({
      source: 'user',
      description: 'Audit diff for bugs',
    });
  });

  it('discovers Codex builtins, prompts:* files, and skills', () => {
    const home = mkTmp('shoal-slash-codex-home-');
    const proj = mkTmp('shoal-slash-codex-proj-');

    writeFile(path.join(home, '.codex', 'prompts', 'triage.md'), '---\ndescription: Triage incoming issues\n---\n');
    writeFile(path.join(proj, '.codex', 'skills', 'db-check', 'SKILL.md'), '---\ndescription: Check migrations\n---\n');

    const res = getSlashCommands('codex', proj, { homeDir: home, bypassCache: true });
    expect(res.commands.find((c) => c.name === 'approvals')?.behavior).toBe('terminal');
    expect(res.commands.find((c) => c.name === 'prompts:triage')).toMatchObject({
      source: 'user',
      description: 'Triage incoming issues',
    });
    expect(res.commands.find((c) => c.name === 'db-check')).toMatchObject({
      source: 'project',
      description: 'Check migrations',
      isSkill: true,
      prefix: '$',
    });
  });

  it('discovers project skills from .agent/skills alongside .agents/skills', () => {
    const home = mkTmp('shoal-slash-agentdir-home-');
    const proj = mkTmp('shoal-slash-agentdir-proj-');
    writeFile(path.join(proj, '.agent', 'skills', 'verify-app', 'SKILL.md'), '---\nname: verify-app\ndescription: 验证项目主路径\n---\n');

    const codexRes = getSlashCommands('codex', proj, { homeDir: home, bypassCache: true });
    expect(codexRes.commands.find((c) => c.name === 'verify-app')).toMatchObject({
      source: 'project',
      description: '验证项目主路径',
      isSkill: true,
      prefix: '$',
    });

    const agyRes = getSlashCommands('agy', proj, { homeDir: home, bypassCache: true });
    expect(agyRes.commands.find((c) => c.name === 'verify-app')).toMatchObject({
      source: 'project',
      description: '验证项目主路径',
      isSkill: true,
    });
  });

  it('discovers Antigravity builtins and skills without duplicating builtin names', () => {
    const home = mkTmp('shoal-slash-agy-home-');
    writeFile(path.join(home, '.gemini', 'skills', 'plan', 'SKILL.md'), '---\nname: plan\ndescription: Duplicate\n---\n');
    writeFile(path.join(home, '.gemini', 'skills', 'custom-agy', 'SKILL.md'), '---\ndescription: Custom agy skill\n---\n');

    const res = getSlashCommands('agy', undefined, { homeDir: home, bypassCache: true });
    const plans = res.commands.filter((c) => c.name === 'plan');
    expect(plans).toHaveLength(1);
    expect(plans[0].source).toBe('builtin');
    expect(res.commands.find((c) => c.name === 'custom-agy')).toMatchObject({
      source: 'user',
      description: 'Custom agy skill',
    });
  });
});
