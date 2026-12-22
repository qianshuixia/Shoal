import { describe, expect, it } from 'vitest';
import type { SlashCommandItem } from '../../../shared/protocol.ts';
import {
  extractSlashQuery,
  filterSlashCommands,
  formatCommandToken,
  resolveSlashExecution,
  shouldAutoFillArgsOnEnter,
  SLASH_MENU_TABS,
} from './slashCommands.ts';

const SAMPLE: SlashCommandItem[] = [
  { name: 'compact', description: '压缩当前对话上下文', source: 'builtin', behavior: 'control' },
  { name: 'config', description: '打开配置面板', source: 'builtin', behavior: 'terminal' },
  { name: 'model', description: '切换模型', source: 'builtin', behavior: 'terminal', argHint: '[模型名]' },
  { name: 'plan', description: '先规划再执行', source: 'builtin', behavior: 'chat', argHint: '<任务描述>' },
  { name: 'review', description: '审查代码改动', source: 'builtin', behavior: 'chat', argHint: '[范围]' },
  { name: 'deploy-check', description: '发布前检查清单', source: 'project', behavior: 'chat' },
  { name: 'ask-first', description: '追问对齐需求（决策树选择题）', source: 'user', behavior: 'chat', isSkill: true, prefix: '$' },
  { name: 'verify-demo', description: '验证演示项目', source: 'project', behavior: 'chat', isSkill: true },
];

describe('extractSlashQuery', () => {
  it('returns query token while typing command name at line start', () => {
    expect(extractSlashQuery('/')).toBe('');
    expect(extractSlashQuery('/co')).toBe('co');
    expect(extractSlashQuery('/prompts:rev')).toBe('prompts:rev');
  });

  it('returns null for normal text, args after space, or multiline input', () => {
    expect(extractSlashQuery('hello')).toBeNull();
    expect(extractSlashQuery('/plan add slash menu')).toBeNull();
    expect(extractSlashQuery('/compact\nmore')).toBeNull();
  });
});

describe('filterSlashCommands', () => {
  it('ranks exact > prefix > substring > description matches', () => {
    expect(filterSlashCommands(SAMPLE, 'co').map((c) => c.name)).toEqual(['compact', 'config']);
    expect(filterSlashCommands(SAMPLE, 'check').map((c) => c.name)).toEqual(['deploy-check']);
    expect(filterSlashCommands(SAMPLE, '模型').map((c) => c.name)).toEqual(['model']);
  });
});

describe('shouldAutoFillArgsOnEnter', () => {
  it('auto-fills args only for chat commands with required <...> argHint', () => {
    expect(shouldAutoFillArgsOnEnter(SAMPLE[3])).toBe(true); // /plan <任务描述>
    expect(shouldAutoFillArgsOnEnter(SAMPLE[4])).toBe(false); // /review [范围]
    expect(shouldAutoFillArgsOnEnter(SAMPLE[0])).toBe(false); // /compact
    expect(shouldAutoFillArgsOnEnter(SAMPLE[2])).toBe(false); // /model [模型名]
  });
});

describe('resolveSlashExecution', () => {
  it('routes terminal commands without args to terminal mode, and with args to control mode', () => {
    expect(resolveSlashExecution('/model', SAMPLE)).toMatchObject({ mode: 'terminal', command: '/model' });
    expect(resolveSlashExecution('/model sonnet', SAMPLE)).toMatchObject({ mode: 'control', command: '/model sonnet' });
  });

  it('routes control commands to control mode and chat/unknown commands to chat mode', () => {
    expect(resolveSlashExecution('/compact', SAMPLE)).toMatchObject({ mode: 'control', command: '/compact' });
    expect(resolveSlashExecution('/plan build it', SAMPLE)).toMatchObject({ mode: 'chat', command: '/plan build it' });
    expect(resolveSlashExecution('/unknown-cmd foo', SAMPLE)).toMatchObject({ mode: 'chat', command: '/unknown-cmd foo' });
    expect(resolveSlashExecution('plain message', SAMPLE)).toBeNull();
  });
});

describe('skill picker enhancements', () => {
  it('supports $ skill prefix query, formatting, and auto-fill for skills', () => {
    expect(extractSlashQuery('$as')).toBe('as');
    expect(extractSlashQuery('$')).toBe('');
    expect(formatCommandToken(SAMPLE[6])).toBe('$ask-first');
    expect(formatCommandToken(SAMPLE[7])).toBe('/verify-demo');
    expect(shouldAutoFillArgsOnEnter(SAMPLE[6])).toBe(true);
    expect(shouldAutoFillArgsOnEnter(SAMPLE[7])).toBe(true);
  });

  it('filters by Chinese description, tab categories, and floats recent + project verify-* skills', () => {
    expect(filterSlashCommands(SAMPLE, '追问').map((c) => c.name)).toEqual(['ask-first']);
    expect(filterSlashCommands(SAMPLE, '', { tab: 'skills' }).map((c) => c.name)).toEqual([
      'verify-demo',
      'ask-first',
    ]);
    expect(filterSlashCommands(SAMPLE, '', { tab: 'skills', recent: ['ask-first'] }).map((c) => c.name)).toEqual([
      'ask-first',
      'verify-demo',
    ]);
    expect(SLASH_MENU_TABS.map((t) => t.id)).toEqual(['all', 'skills', 'builtin']);
    expect(filterSlashCommands(SAMPLE, '', { tab: 'builtin' }).every((c) => c.source === 'builtin')).toBe(true);
    expect(filterSlashCommands(SAMPLE, '', { onlyDollarSkills: true }).every((c) => c.isSkill)).toBe(true);
  });
});
