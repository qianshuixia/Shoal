import { expect, it } from 'vitest';
import xtermHeadless from '@xterm/headless';
import type { StreamBlock } from '../shared/protocol.ts';
import {
  dedupeLiveAnswer, extractPtyBgTasks, extractPtyInteractivePrompt, extractPtyLiveFromLines, extractPtyPromptState,
  readTermBufferSnapshot,
  type TermLineSample,
} from '../shared/ptyLive.ts';

const { Terminal: HeadlessTerminal } = xtermHeadless;

const mkLines = (rows: Array<string | { text: string; muted?: boolean }>): TermLineSample[] =>
  rows.map((r, i) => (typeof r === 'string' ? { startRow: i, text: r } : { startRow: i, text: r.text, muted: r.muted }));

it('keeps identical live answers across committed turns and ignores still-pending input', () => {
  const blocks: StreamBlock[] = [
    { id: 'first', kind: 'user', text: '第一轮' },
    { id: 'answer', kind: 'assistant', text: '好的。' },
  ];
  expect(dedupeLiveAnswer('好的。', [...blocks, { id: 'queued', kind: 'user', text: '第二轮', pending: 'queued' }])).toBeUndefined();
  expect(dedupeLiveAnswer('好的。', [...blocks, { id: 'second', kind: 'user', text: '第二轮' }])).toBe('好的。');
});

it('keeps paragraph breaks and table borders in live answers', () => {
  const table = ['  ┌──────────────┬────────────┐', '  │ 方案         │ 结论       │', '  └──────────────┴────────────┘'];
  for (const [agent, first] of [['claude', '⏺ 第一段'], ['codex', '• 第一段']] as const) {
    const rows = [agent === 'claude' ? '❯ 你好' : '› 你好', first, '', '  第二段', '', ...table, '', '  结尾'];
    expect(extractPtyLiveFromLines(agent, mkLines(rows), '你好').answerText).toBe(
      ['第一段', '', '第二段', '', ...table.map((l) => l.slice(2)), '', '结尾'].join('\n'),
    );
  }
});

it('keeps the input box and custom status line out of the live Claude answer', () => {
  const rows = ['❯ 你好', '⏺ 回答正文', '', '✻ Cooking… (3s · esc to interrupt)', '', '─'.repeat(60), '❯ ', '─'.repeat(60), '  G:\\proj  main ?1', '  Opus (high) · 0s · $0.00'];
  expect(extractPtyLiveFromLines('claude', mkLines(rows), '你好').answerText).toBe('回答正文');
});

it('keeps text streamed onto the same line after an already committed message', () => {
  const done = 'The deploy preview succeeded and returned status 200.';
  const blocks: StreamBlock[] = [{ id: 'u', kind: 'user', text: 'go' }, { id: 'a', kind: 'assistant', text: done }];
  expect(dedupeLiveAnswer(`${done} The actual release failed.`, blocks)).toBe('The actual release failed.');
  expect(dedupeLiveAnswer(`${done} 新的一段\n第二行`, blocks)).toBe('新的一段\n第二行');
  expect(dedupeLiveAnswer(`${done} \`HEAD\` moved.`, blocks)).toBe('`HEAD` moved.');
  expect(dedupeLiveAnswer(done, blocks)).toBeUndefined();
  const linked = '详细请看 [开发文档说明](https://example.com/very/long/path/to/docs.html) 的 **第三章**，另见 [附录](https://example.com/b)。';
  const linkedBlocks: StreamBlock[] = [{ id: 'l', kind: 'assistant', text: linked }];
  expect(dedupeLiveAnswer(`${linked} 补充：新的说明内容`, linkedBlocks)).toBe('补充：新的说明内容');
  expect(dedupeLiveAnswer(`${linked}补充`, linkedBlocks)).toBe('补充');
  expect(dedupeLiveAnswer(`${linked}**「文件」**。`, linkedBlocks)).toBe('**「文件」**。');
  const double = 'Markdown 的加粗标记写作 `` **` ``，前后需要成对使用。';
  expect(dedupeLiveAnswer(`${double}**New bold**.`, [{ id: 'd', kind: 'assistant', text: double }])).toBe('**New bold**.');
  const literal = 'Markdown 的加粗标记写作 `**`，前后需要成对使用才会生效。';
  expect(dedupeLiveAnswer(`${literal}**「文件」**。`, [{ id: 'm', kind: 'assistant', text: literal }])).toBe('**「文件」**。');
  expect(dedupeLiveAnswer('cat file | sort', [{ id: 'a', kind: 'assistant', text: 'cat file sort' }])).toBe('cat file | sort');
});

it('recognizes a committed Markdown table in its box-drawn form', () => {
  const blocks: StreamBlock[] = [{ id: 'a', kind: 'assistant', text: '对比如下：\n\n| 方案 | 结论 |\n|---|---|\n| 甲方案 | 可行 |' }];
  expect(dedupeLiveAnswer('对比如下：\n\n┌────┬────┐\n│ 方案 │ 结论 │\n├────┼────┤\n│ 甲方案 │ 可行 │\n└────┴────┘', blocks)).toBeUndefined();
});

it('does not misclassify an unframed multi-line draft ending with a bare glyph as empty', () => {
  const threeLines = [
    { startRow: 0, text: '> first line of draft', wrapped: false },
    { startRow: 1, text: '  second indented line', wrapped: false },
    { startRow: 2, text: '> ', wrapped: false },
  ];
  const st3 = extractPtyPromptState('fake', threeLines, false);
  expect(st3.found).toBe(true);
  expect(st3.draft?.text).toContain('first line of draft');
  expect(st3.draft?.multiline).toBe(true);

  const twoLines = [
    { startRow: 0, text: '› first line', wrapped: false },
    { startRow: 1, text: '› ', wrapped: false },
  ];
  const st2 = extractPtyPromptState('codex', twoLines, false);
  expect(st2.found).toBe(false);
  expect(st2.draft).toBeNull();
});

it('extracts agy ask_question single-select picker cleanly and prevents LiveTail Markdown leak', () => {
  const lines = mkLines([
    '────────────────────────────────────────────────────────────────────────────────',
    '',
    'Question 1/6: Q1 (2 级 · 昇龙破空重做) ：采纳 3 段飞龙冲霄浮空 + 腾蛟 0.6s 原地影龙重放 + 火化昇龍烈火，默认龙色选哪套？',
    '',
    '> 1. (Recommended) 1A 原作青碧白炽龙（忠实群英传 Magic_127，黄土战场高辨识，插火化书变赤焰昇龍烈火反',
    '     差大）',
    '  2. 1B 鎏金苍白龙（延续主角骑将暖金主色调）',
    '  3. Write-in...',
    '',
    '  ↑/↓ Navigate · → Next · enter Select · esc Skip · ctrl+r Review',
    'esc to cancel                                                                                auto · Gemi',
  ]);

  const parsed = extractPtyInteractivePrompt('agy', lines, false);
  expect(parsed).not.toBeNull();
  expect(parsed?.mode).toBe('select');
  expect(parsed?.progress).toEqual({ current: 1, total: 6 });
  expect(parsed?.title).toBe('Q1 (2 级 · 昇龙破空重做) ：采纳 3 段飞龙冲霄浮空 + 腾蛟 0.6s 原地影龙重放 + 火化昇龍烈火，默认龙色选哪套？');
  expect(parsed?.selectedIndex).toBe(0);
  expect(parsed?.options).toHaveLength(3);
  expect(parsed?.options[0]).toMatchObject({
    index: 0,
    number: '1',
    recommended: true,
    selected: true,
    label: '1A 原作青碧白炽龙（忠实群英传 Magic_127，黄土战场高辨识，插火化书变赤焰昇龍烈火反差大）',
  });
  expect(parsed?.options[2]).toMatchObject({ index: 2, number: '3', label: 'Write-in...', isWriteIn: true });
  expect(parsed?.actions.map(a => a.id)).toEqual(['next', 'review', 'skip']);

  // LiveTail MUST NOT leak the interactive picker lines into Markdown answerText!
  const live = extractPtyLiveFromLines('agy', lines, undefined, false);
  expect(live.answerText).toBeUndefined();
});

it('extracts multi-select, write-in, and review screens accurately', () => {
  const multi = extractPtyInteractivePrompt('agy', mkLines([
    '────────────────────────────────────────────',
    'Question 2/4: 需要启用哪些检查？',
    '',
    '> 1. [x] 类型检查',
    '  2. [ ] 单元测试',
    '  3. [ ] Write-in...',
    '',
    '  ↑/↓ Navigate · space Toggle · ← Prev · → Next · enter Confirm · esc Skip · ctrl+r Review',
  ]), false);
  expect(multi?.mode).toBe('multi');
  expect(multi?.options.map(o => o.checked)).toEqual([true, false, false]);
  expect(multi?.actions.map(a => a.id)).toEqual(['prev', 'next', 'confirm', 'review', 'skip']);

  const writeInEmpty = extractPtyInteractivePrompt('agy', mkLines([
    '────────────────────────────────────────────',
    'Question 3/4: 补充其他意见？',
    '',
    '  1. 保持默认',
    '> 2. Write-in...',
    '  >',
    '',
    '  enter Confirm · esc Back',
  ]), false);
  expect(writeInEmpty?.mode).toBe('write-in');
  expect(writeInEmpty?.writeInText).toBe('');

  const writeIn = extractPtyInteractivePrompt('agy', mkLines([
    '────────────────────────────────────────────',
    'Question 3/4: 补充其他意见？',
    '',
    '  1. 保持默认',
    '> 2. Write-in...',
    '  > 改用暗金色龙焰',
    '',
    '  enter Confirm · esc Back',
  ]), false);
  expect(writeIn?.mode).toBe('write-in');
  expect(writeIn?.progress).toEqual({ current: 3, total: 4 });
  expect(writeIn?.writeInText).toBe('改用暗金色龙焰');

  const review = extractPtyInteractivePrompt('agy', mkLines([
    '────────────────────────────────────────────',
    'Review Answers',
    '',
    '1. Q1: 1A 原作青碧白炽龙',
    '2. Q2: 类型检查',
    '',
    '> Submit All',
    '  Back',
    '',
    '  ↑/↓ Navigate · enter Select · esc Back',
  ]), false);
  expect(review?.mode).toBe('review');
  expect(review?.subtitle).toContain('1. Q1: 1A 原作青碧白炽龙');
  expect(review?.options).toMatchObject([
    { label: 'Submit All', selected: true, isSubmit: true },
    { label: 'Back', selected: false, isBack: true },
  ]);
});

it('extracts Claude AskUserQuestion and Codex request_user_input while rejecting normal prose and idle prompts', () => {
  const claude = extractPtyInteractivePrompt('claude', mkLines([
    '← ☐ Auth  ☐ Cache  ✓ Submit →',
    'Which authentication method should we use?',
    '❯ 1. OAuth 2.0',
    { text: '     Recommended for multi-tenant apps', muted: true },
    '  2. API Key',
    '  3. Type something.',
    'Enter to select · ↑/↓ to navigate · Esc to cancel',
  ]), false);
  expect(claude?.mode).toBe('select');
  expect(claude?.options[0]).toMatchObject({
    label: 'OAuth 2.0',
    description: 'Recommended for multi-tenant apps',
    selected: true,
  });
  expect(claude?.options[2].isWriteIn).toBe(true);

  const codex = extractPtyInteractivePrompt('codex', mkLines([
    'Question 1/2',
    'Target runtime environment?',
    '› 1. Node 22 (Recommended)',
    '  2. Bun',
    'tab to add notes | enter to submit answer | esc to interrupt',
  ]), false);
  expect(codex?.mode).toBe('select');
  expect(codex?.progress).toEqual({ current: 1, total: 2 });
  expect(codex?.options[0]).toMatchObject({ label: 'Node 22', recommended: true, selected: true });

  // Anti-false-positive guards: normal Markdown prose, idle prompt, or alternate screen must return null.
  expect(extractPtyInteractivePrompt('agy', mkLines([
    'Question 1/2: Here is my summary:',
    '1. First item',
    '2. Second item',
  ]), false)).toBeNull();

  expect(extractPtyInteractivePrompt('agy', mkLines([
    'Question 1/2: Previous screen',
    '> 1. Option A',
    '  2. Option B',
    '────────────────────────────────────────────',
    '> ',
    '────────────────────────────────────────────',
    '  auto · Gemini 4',
  ]), false)).toBeNull();

  expect(extractPtyInteractivePrompt('agy', mkLines([
    'Question 1/2: Pick one',
    '> 1. A',
    '  2. B',
    '  ↑/↓ Navigate · enter Select · esc Skip',
  ]), true)).toBeNull();
});

it('never swallows ordinary Markdown blockquotes without a live shortcut hint bar or with prose instructions', () => {
  const bareMarkdown = mkLines([
    'Question 1/2: Which format?',
    '> 1. JSON',
    '  2. YAML',
  ]);
  expect(extractPtyInteractivePrompt('agy', bareMarkdown, false)).toBeNull();

  const markdownLines = mkLines([
    '> compare formats',
    'Question 1/2: Which format?',
    '> 1. JSON',
    '  2. YAML',
  ]);
  expect(extractPtyInteractivePrompt('agy', markdownLines, false)).toBeNull();
  const live = extractPtyLiveFromLines('agy', markdownLines, 'compare formats', false);
  expect(live.answerText).toContain('Question 1/2: Which format?');
  expect(live.answerText).toContain('> 1. JSON');
  expect(live.answerText).toContain('2. YAML');

  // Prose sentences mentioning arrow/Enter instructions MUST NOT masquerade as a TUI shortcut hint bar.
  const proseInstructionLines = mkLines([
    '> compare formats',
    'Question 1/2: Which format?',
    '> 1. JSON',
    '  2. YAML',
    'Use ↑/↓ to navigate and Enter to select.',
  ]);
  expect(extractPtyInteractivePrompt('agy', proseInstructionLines, false)).toBeNull();
  const proseLive = extractPtyLiveFromLines('agy', proseInstructionLines, 'compare formats', false);
  expect(proseLive.answerText).toContain('Use ↑/↓ to navigate and Enter to select.');
});

it('handles narrow-screen unindented wrapped option lines and wrapped hint bars without leaking to LiveTail', () => {
  const narrowLines = mkLines([
    '────────────────────────────────────────',
    'Question 1/2: Which format should we ship?',
    '',
    '> 1. JSON format with strict schema validation',
    'that hard-wraps onto column 0 without indent',
    '  2. YAML format',
    '',
    '  ↑/↓ Navigate ·',
    '  enter Select',
  ]);
  const parsed = extractPtyInteractivePrompt('agy', narrowLines, false);
  expect(parsed).not.toBeNull();
  expect(parsed?.mode).toBe('select');
  expect(parsed?.options).toHaveLength(2);
  expect(parsed?.options[0].label).toBe('JSON format with strict schema validation that hard-wraps onto column 0 without indent');
  expect(parsed?.options[1].label).toBe('YAML format');
  const live = extractPtyLiveFromLines('agy', narrowLines, undefined, false);
  expect(live.answerText).toBeUndefined();

  // Also handle a hint token broken right across two narrow rows (`↑/↓ Navigate · enter` / `Select · esc Skip`).
  const splitTokenHint = mkLines([
    '────────────────────────────────────────',
    'Question 1/2: Pick one',
    '> 1. Alpha',
    '  2. Beta',
    '↑/↓ Navigate · enter',
    'Select · esc Skip',
  ]);
  const parsedSplit = extractPtyInteractivePrompt('agy', splitTokenHint, false);
  expect(parsedSplit?.mode).toBe('select');
  expect(parsedSplit?.options).toHaveLength(2);
  expect(extractPtyLiveFromLines('agy', splitTokenHint, undefined, false).answerText).toBeUndefined();

  // 3-line narrow-screen wrapped hint bars (both mid-token break across 3 lines AND unindented continuation starting with `other`/`no`).
  const threeLineWrapped = mkLines([
    '───────────────────────────────────',
    'Question 2/4: Pool strategy?',
    '> 1. [x] Share pool with',
    'other services in cluster',
    '  2. [ ] Isolate with',
    'no shared connections',
    '↑/↓ Navigate · space Toggle · ←',
    'Prev · → Next · enter Confirm · esc',
    'Skip · ctrl+r Review',
  ]);
  const parsed3 = extractPtyInteractivePrompt('agy', threeLineWrapped, false);
  expect(parsed3?.mode).toBe('multi');
  expect(parsed3?.options).toHaveLength(2);
  expect(parsed3?.options[0].label).toBe('Share pool with other services in cluster');
  expect(parsed3?.options[1].label).toBe('Isolate with no shared connections');
  expect(parsed3?.actions.map(a => a.id)).toEqual(['prev', 'next', 'confirm', 'review', 'skip']);
  expect(extractPtyLiveFromLines('agy', threeLineWrapped, undefined, false).answerText).toBeUndefined();

  // 3-line wrapped hint where line 1 is standalone and lines 2+3 break mid-token must consume ALL 3 lines (never polluting option 2).
  const threeLineMixed = mkLines([
    '───────────────────────────────────',
    'Question 1/2: Confirm choice?',
    '> 1. Keep',
    '  2. Replace',
    '↑/↓ Navigate · → Next ·',
    'enter Confirm · esc',
    'Back',
  ]);
  const parsed3Mixed = extractPtyInteractivePrompt('agy', threeLineMixed, false);
  expect(parsed3Mixed?.mode).toBe('select');
  expect(parsed3Mixed?.options[1].label).toBe('Replace');
  expect(parsed3Mixed?.actions.map(a => a.id)).toEqual(['next', 'back']);
});

it('classifies optionless Review Answers as review even when user answers mention write-in/自定义回答 or use Chinese headings, and maps Tab/Shift+Tab accurately', () => {
  const reviewNoOpts = extractPtyInteractivePrompt('agy', mkLines([
    '────────────────────────────────────────────',
    'Review Answers',
    '',
    '1. Q1: 加上自定义回答',
    '2. Q2: write-in strict mode',
    '',
    '  enter Submit · esc Back',
  ]), false);
  expect(reviewNoOpts?.mode).toBe('review');
  expect(reviewNoOpts?.subtitle).toContain('加上自定义回答');
  expect(reviewNoOpts?.actions.map(a => [a.id, a.key])).toEqual([
    ['submit', 'enter'],
    ['back', 'esc'],
  ]);

  const chineseReview = extractPtyInteractivePrompt('agy', mkLines([
    '────────────────────────────────────────────',
    '核对回答',
    '',
    '1. Q1: 保持默认',
    '',
    '  enter Confirm · esc Back',
  ]), false);
  expect(chineseReview?.mode).toBe('review');
  expect(chineseReview?.actions.map(a => [a.id, a.key])).toEqual([
    ['submit', 'enter'],
    ['back', 'esc'],
  ]);

  const tabNav = extractPtyInteractivePrompt('claude', mkLines([
    'Question 1/2: Pick database?',
    '❯ 1. SQLite',
    '  2. Postgres',
    '  ↑/↓ Navigate · shift+tab Prev · tab Next · enter Select · esc Cancel',
  ]), false);
  expect(tabNav?.mode).toBe('select');
  expect(tabNav?.actions.find(a => a.id === 'prev')).toMatchObject({ key: 'shift+tab', keyHint: 'Shift+Tab' });
  expect(tabNav?.actions.find(a => a.id === 'next')).toMatchObject({ key: 'tab', keyHint: 'Tab' });
});

it('extracts agy wrapped bare-number CJK options (e.g. standalone `  2.` / `> 2.`) without leaking into LiveTail', () => {
  const realAgyLines = mkLines([
    '────────────────────────────────────────────────────────────────────────────────',
    'Question 2/3: 月禄（¥30）卡片及同源月禄弹窗上的“立刻送300 / 每天送20”如何处理？',
    '',
    '> 1. (Recommended)',
    '保留月禄，去掉“立刻送300”（前端隐藏该行并把“每天送20”改为“每日领取20”，双端清零月禄立即发放玉',
    '璧，仅保留30天每日领取）',
    '  2.',
    '保留月禄权益仅去“送”字（改写为“立即获得300”“每日领取20”，并修复服务端重复发600玉璧的叠加问题',
    '）',
    '  3. 直接隐藏/下架充值页的月禄卡片，仅保留 6 档玉璧直充',
    '  4. Write-in...',
    '',
    '  ↑/↓ Navigate · ← Back · → Next · enter Select · esc Skip · ctrl+r Review',
    'esc to cancel                                              auto · Gemini 4 Neon',
  ]);

  const parsed = extractPtyInteractivePrompt('agy', realAgyLines, false);
  expect(parsed).not.toBeNull();
  expect(parsed?.mode).toBe('select');
  expect(parsed?.progress).toEqual({ current: 2, total: 3 });
  expect(parsed?.selectedIndex).toBe(0);
  expect(parsed?.options).toHaveLength(4);
  expect(parsed?.options[0]).toMatchObject({
    index: 0,
    number: '1',
    recommended: true,
    selected: true,
    label: '保留月禄，去掉“立刻送300”（前端隐藏该行并把“每天送20”改为“每日领取20”，双端清零月禄立即发放玉璧，仅保留30天每日领取）',
  });
  expect(parsed?.options[1]).toMatchObject({
    index: 1,
    number: '2',
    selected: false,
    label: '保留月禄权益仅去“送”字（改写为“立即获得300”“每日领取20”，并修复服务端重复发600玉璧的叠加问题）',
  });
  expect(parsed?.options[2]).toMatchObject({
    index: 2,
    number: '3',
    label: '直接隐藏/下架充值页的月禄卡片，仅保留 6 档玉璧直充',
  });
  expect(parsed?.options[3]).toMatchObject({ index: 3, number: '4', label: 'Write-in...', isWriteIn: true });
  expect(parsed?.actions.map((a) => a.id)).toEqual(['prev', 'next', 'review', 'skip']);
  expect(extractPtyLiveFromLines('agy', realAgyLines, undefined, false).answerText).toBeUndefined();

  // Cursor sitting on the bare wrapped Option 2 (`> 2.`) AND bare wrapped multi-select checkboxes (`> 1. [x]`).
  const cursorOnBare2 = mkLines([
    '────────────────────────────────────────',
    'Question 2/3: 月禄如何处理？',
    '',
    '  1. (Recommended)',
    '保留月禄，去掉“立刻送300”',
    '> 2.',
    '保留月禄权益仅去“送”字',
    '  3. Write-in...',
    '',
    '  ↑/↓ Navigate · ← Back · → Next · enter Select · esc Skip',
  ]);
  const parsed2 = extractPtyInteractivePrompt('agy', cursorOnBare2, false);
  expect(parsed2?.mode).toBe('select');
  expect(parsed2?.selectedIndex).toBe(1);
  expect(parsed2?.options[1]).toMatchObject({ number: '2', selected: true, label: '保留月禄权益仅去“送”字' });

  const bareMulti = mkLines([
    '────────────────────────────────────────',
    'Question 1/2: 多选长选项？',
    '> 1. [x]',
    '保留完整双端回归测试与配置表检查',
    '  2. [ ]',
    '仅运行轻量类型检查',
    '  ↑/↓ Navigate · space Toggle · enter Confirm · esc Skip',
  ]);
  const parsedMulti = extractPtyInteractivePrompt('agy', bareMulti, false);
  expect(parsedMulti?.mode).toBe('multi');
  expect(parsedMulti?.options).toMatchObject([
    { number: '1', checked: true, label: '保留完整双端回归测试与配置表检查' },
    { number: '2', checked: false, label: '仅运行轻量类型检查' },
  ]);
});

it('keeps revisited single-select `✓` in select mode, supports spaced options and bottom todolist chrome', () => {
  // Single-select revisited via `← Back` renders `✓` on the previously chosen option without `space Toggle`:
  // MUST stay `mode: 'select'` (never misclassified as `multi`!) and expose `answered: true`.
  const revisited = mkLines([
    '────────────────────────────────────────',
    'Question 1/3: 本次要怎么提交并推送？',
    '',
    '> 1. ✓ (Recommended)',
    '全部未提交改动一起提交并推送',
    '  2. 仅拆分提交本会话改动',
    '  3. Write-in...',
    '',
    '  ↑/↓ Navigate · → Next · enter Select · esc Skip · ctrl+r Review',
    '  ⎿  ✓ 提交并推送双端第七、八项改动',
    '     ● 与用户确认第九项改造方案',
    'esc to cancel                                              auto · Gemini 4 Neon',
  ]);
  const parsedRev = extractPtyInteractivePrompt('agy', revisited, false);
  expect(parsedRev?.mode).toBe('select');
  expect(parsedRev?.options[0]).toMatchObject({
    number: '1',
    recommended: true,
    answered: true,
    selected: true,
    label: '全部未提交改动一起提交并推送',
  });
  expect(parsedRev?.options[0].checked).toBeUndefined();
  expect(extractPtyLiveFromLines('agy', revisited, undefined, false).answerText).toBeUndefined();

  // Blank lines separating options with descriptions must NOT break the option group.
  const spaced = mkLines([
    '────────────────────────────────────────',
    'Question 1/2: Choose deployment strategy?',
    '',
    '> 1. Rolling update',
    { text: '     Zero downtime with gradual rollout', muted: true },
    '',
    '  2. Blue-green',
    { text: '     Instant rollback via traffic switch', muted: true },
    '',
    '  3. Write-in...',
    '',
    '  ↑/↓ Navigate · enter Select · esc Cancel',
  ]);
  const parsedSpaced = extractPtyInteractivePrompt('claude', spaced, false);
  expect(parsedSpaced?.mode).toBe('select');
  expect(parsedSpaced?.options).toHaveLength(3);
  expect(parsedSpaced?.options[0]).toMatchObject({
    number: '1',
    label: 'Rolling update',
    description: 'Zero downtime with gradual rollout',
  });
  expect(parsedSpaced?.options[1]).toMatchObject({
    number: '2',
    label: 'Blue-green',
    description: 'Instant rollback via traffic switch',
  });

  // Unindented column-0 `"2."` wrapped inside Option 1 prose must NOT hijack Option 2 when real `  2.` follows.
  const proseNumber = mkLines([
    '────────────────────────────────────────',
    'Question 1/2: 核对版本号？',
    '> 1. 升级到第',
    '2.',
    '版并保留兼容',
    '  2. 维持当前版本',
    '  ↑/↓ Navigate · enter Select · esc Skip',
  ]);
  const parsedProseNum = extractPtyInteractivePrompt('agy', proseNumber, false);
  expect(parsedProseNum?.mode).toBe('select');
  expect(parsedProseNum?.options).toHaveLength(2);
  expect(parsedProseNum?.options[0].label).toBe('升级到第2.版并保留兼容');
  expect(parsedProseNum?.options[1].label).toBe('维持当前版本');

  // Muted placeholder text inside Write-in input must NOT be reported as user-typed `writeInText`,
  // while bright user text after a dim `>` glyph (`muted: true, promptTextMuted: false`) or gray box border MUST be preserved.
  const mutedWriteIn = extractPtyInteractivePrompt('agy', [
    { startRow: 0, text: '────────────────────────────────────────────' },
    { startRow: 1, text: 'Question 1/2: 自定义说明？' },
    { startRow: 2, text: '  1. 默认' },
    { startRow: 3, text: '> 2. Write-in...' },
    { startRow: 4, text: '  > Type your answer...', promptTextMuted: true },
    { startRow: 5, text: '  enter Confirm · shift+enter Newline · esc Back' },
  ], false);
  expect(mutedWriteIn?.mode).toBe('write-in');
  expect(mutedWriteIn?.writeInText).toBe('');

  const brightWriteInDimGlyph = extractPtyInteractivePrompt('agy', [
    { startRow: 0, text: '────────────────────────────────────────────' },
    { startRow: 1, text: 'Question 1/2: 自定义说明？' },
    { startRow: 2, text: '  1. 默认' },
    { startRow: 3, text: '> 2. Write-in...' },
    { startRow: 4, text: '  > 真实用户输入', muted: true, promptTextMuted: false },
    { startRow: 5, text: '  enter Confirm · esc Back' },
  ], false);
  expect(brightWriteInDimGlyph?.mode).toBe('write-in');
  expect(brightWriteInDimGlyph?.writeInText).toBe('真实用户输入');

  const boxedWriteIn = extractPtyInteractivePrompt('agy', [
    { startRow: 0, text: '╭──────────────────────────────────────────╮' },
    { startRow: 1, text: '│ Question 1/2: 自定义说明？               │' },
    { startRow: 2, text: '│   1. 默认                                │' },
    { startRow: 3, text: '│ > 2. Write-in...                         │' },
    { startRow: 4, text: '│   > 灰框内真实输入                       │', muted: true },
    { startRow: 5, text: '│   enter Confirm · esc Back               │' },
    { startRow: 6, text: '╰──────────────────────────────────────────╯' },
  ], false);
  expect(boxedWriteIn?.mode).toBe('write-in');
  expect(boxedWriteIn?.writeInText).toBe('灰框内真实输入');

  // Bare option header immediately followed by unindented `Write-in...` / `自定义回答` / `Cancel` must attach as label (never drop option).
  const bareWriteInOpt = extractPtyInteractivePrompt('agy', mkLines([
    '────────────────────────────────────────',
    'Question 1/2: 下一步操作？',
    '  1. 继续执行',
    '> 2.',
    'Write-in...',
    '  3.',
    'Cancel',
    '  ↑/↓ Navigate · enter Select · esc Skip',
  ]), false);
  expect(bareWriteInOpt?.mode).toBe('select');
  expect(bareWriteInOpt?.selectedIndex).toBe(1);
  expect(bareWriteInOpt?.options).toMatchObject([
    { number: '1', label: '继续执行' },
    { number: '2', label: 'Write-in...', selected: true, isWriteIn: true },
    { number: '3', label: 'Cancel' },
  ]);

  // Indented leading-checkmark option (`  ✓ 1. ...`) above cursor must NOT be truncated by top-boundary marker scan,
  // and a wrapped `Question N/M: 核对...` title must stay joined inside `title` (not split into `subtitle`).
  const leadingCheckOpt = extractPtyInteractivePrompt('agy', mkLines([
    '────────────────────────────────────────',
    'Question 1/2: 核对已选项并在必要时',
    '补充额外约束？',
    '  ✓ 1. 已选方案 A',
    '>   2. 候选方案 B',
    '  ↑/↓ Navigate · enter Select · esc Skip',
  ]), false);
  expect(leadingCheckOpt?.mode).toBe('select');
  expect(leadingCheckOpt?.title).toBe('核对已选项并在必要时补充额外约束？');
  expect(leadingCheckOpt?.subtitle).toBeUndefined();
  expect(leadingCheckOpt?.options).toMatchObject([
    { number: '1', label: '已选方案 A', answered: true },
    { number: '2', label: '候选方案 B', selected: true },
  ]);

  // Framed composer draft containing an unindented column-0 `2.` continuation must still be recognized as a user draft (not a menu).
  const framedDraftWithBare2 = extractPtyPromptState('agy', mkLines([
    '────────────────────────────────────────',
    '> 1. 升级到第',
    '2.',
    '版并保留兼容',
    '────────────────────────────────────────',
    '  auto · Gemini 4',
  ]), false);
  expect(framedDraftWithBare2.found).toBe(true);
  expect(framedDraftWithBare2.draft?.text).toContain('升级到第');
});

it('extracts real Claude Code AskUserQuestion layouts (spaced tabs, internal divider before Chat about this, extra hints)', () => {
  const realClaude = mkLines([
    '────────────────────────────────────────────────────────────────────────────────',
    '←  □ 提交 G5  □ UC 收口  ✓ Submit  →',
    '',
    '│ G5 数值线收尾已验收：我独立复算后，四档超 40 分钟的玩家 82% → 48.3%，每人最长间隔 P90 72 → 48 分钟；现在要提交 7',
    '│ 个文件：tools/balance 下的 balance.py、design.py。可以提交吗？',
    '',
    '❯ 1. 提交 (Recommended)',
    { text: '     只 add 这 7 个文件，提交说明是 feat(balance): G5 数值线收尾；不推送', muted: true },
    '  2. 先不提交',
    { text: '     留在工作区，等 G1 验收后再一起问', muted: true },
    '  3. Type something.',
    '────────────────────────────────────────────────────────────────────────────────',
    '  4. Chat about this',
    '',
    'Enter to select · Tab/Arrow keys to navigate · Esc to cancel',
  ]);
  const parsed = extractPtyInteractivePrompt('claude', realClaude, false);
  expect(parsed).not.toBeNull();
  expect(parsed?.mode).toBe('select');
  expect(parsed?.title).toBe('G5 数值线收尾已验收：我独立复算后，四档超 40 分钟的玩家 82% → 48.3%，每人最长间隔 P90 72 → 48 分钟；现在要提交 7个文件：tools/balance 下的 balance.py、design.py。可以提交吗？');
  expect(parsed?.subtitle).toBe('←  □ 提交 G5  □ UC 收口  ✓ Submit  →');
  expect(parsed?.selectedIndex).toBe(0);
  expect(parsed?.options).toHaveLength(4);
  expect(parsed?.options[0]).toMatchObject({
    number: '1',
    label: '提交',
    recommended: true,
    selected: true,
    description: '只 add 这 7 个文件，提交说明是 feat(balance): G5 数值线收尾；不推送',
  });
  expect(parsed?.options[2]).toMatchObject({ number: '3', label: 'Type something.', isWriteIn: true });
  expect(parsed?.options[3]).toMatchObject({ number: '4', label: 'Chat about this', selected: false });
  expect(parsed?.actions.map(a => a.id)).toEqual(['prev', 'next', 'cancel']);
  expect(extractPtyLiveFromLines('claude', realClaude, undefined, false).answerText).toBeUndefined();

  // Claude preview / side-by-side layout with unnumbered `Chat about this` and extended hint tokens (`n to add notes`, `Tab to switch questions`, `ctrl+g to edit in VS Code`, vim `-- INSERT --`).
  const claudePreview = mkLines([
    '────────────────────────────────────────────────────────────────────────────────',
    '←  □ Design A  □ Design B  ✓ Submit  →',
    'Which layout should we pick?',
    '❯ 1. Compact',
    '  2. Spacious',
    '────────────────────────────────────────────────────────────────────────────────',
    '  Chat about this',
    '',
    '-- INSERT -- · Enter to select · ↑/↓ to navigate · n to add notes · Tab to switch questions · ctrl+g to edit in VS Code · Esc to cancel',
  ]);
  const parsedPreview = extractPtyInteractivePrompt('claude', claudePreview, false);
  expect(parsedPreview?.mode).toBe('select');
  expect(parsedPreview?.title).toBe('Which layout should we pick?');
  expect(parsedPreview?.options.map(o => o.label)).toEqual(['Compact', 'Spacious', 'Chat about this']);
  expect(parsedPreview?.actions.map(a => a.id)).toEqual(['prev', 'next', 'cancel']);
});

it('extracts real Codex request_user_input layouts (unanswered progress, notes prompt, multi-question hints)', () => {
  const realCodex = mkLines([
    'Question 1/2 (1 unanswered)',
    'Target runtime environment?',
    '› 1. Node 22 (Recommended)',
    { text: '     Standard LTS runtime', muted: true },
    '  2. Bun',
    '  3. None of the above',
    '  Optionally, add details in notes (tab)',
    '←/→ to navigate questions | tab to add notes or esc to clear notes | enter to submit all | esc to interrupt',
  ]);
  const parsed = extractPtyInteractivePrompt('codex', realCodex, false);
  expect(parsed).not.toBeNull();
  expect(parsed?.mode).toBe('select');
  expect(parsed?.progress).toEqual({ current: 1, total: 2 });
  expect(parsed?.title).toBe('Target runtime environment?');
  expect(parsed?.selectedIndex).toBe(0);
  expect(parsed?.options).toHaveLength(3);
  expect(parsed?.options[0]).toMatchObject({
    number: '1',
    label: 'Node 22',
    recommended: true,
    selected: true,
    description: 'Standard LTS runtime',
  });
  expect(parsed?.options[2]).toMatchObject({ number: '3', label: 'None of the above' });
  expect(parsed?.actions.map(a => a.id)).toEqual(['prev', 'next', 'cancel']);
  expect(extractPtyLiveFromLines('codex', realCodex, undefined, false).answerText).toBeUndefined();

  // Codex with trailing `Type your answer (optional)` hint under options MUST stay in `select` mode (not misclassified as `write-in`).
  const codexOptionalNote = mkLines([
    'Question 2/2 (1 unanswered)',
    'Choose cache backend?',
    '› 1. Redis',
    '  2. Memory',
    '  Type your answer (optional)',
    'tab to add notes | enter to submit answer | esc to interrupt',
  ]);
  const parsedOpt = extractPtyInteractivePrompt('codex', codexOptionalNote, false);
  expect(parsedOpt?.mode).toBe('select');
  expect(parsedOpt?.options.map(o => o.label)).toEqual(['Redis', 'Memory']);
});

it('filters CLI interrupted banners out of live thinkingText and answerText across agy, claude and codex', () => {
  const agyLines = mkLines([
    '> 没看到你说的 首页舞台右上角 Torch / 火把光按钮 啊 怎么进入',
    '  马上查看用户发的截图并定位按钮未显示的原因。',
    '● Read(~/AppData/Local/Temp/QQ_2026-12-04_16-50-44.png) (ctrl+o to expand)',
    '',
    { text: '  ⎿  Interrupted · What should Antigravity CLI do instead?', muted: true },
    '────────────────────────────────────────────────────────────────────────────',
    '>',
    '────────────────────────────────────────────────────────────────────────────',
    '  ● [15:35:44] pnpm exec wrangler dev running',
    '────────────────────────────────────────────────────────────────────────────',
    '? for shortcuts                                      auto · Gemini 4 Neon · xhigh',
  ]);
  const agyLive = extractPtyLiveFromLines('agy', agyLines, '没看到你说的 首页舞台右上角 Torch / 火把光按钮 啊 怎么进入', false);
  expect(agyLive.thinkingText).toBeUndefined();
  expect(agyLive.answerText).toBeUndefined();

  const claudeLines = mkLines([
    '● Reading 1 file…',
    { text: '  ⎿ \u00a0Interrupted · What should Claude do instead?', muted: true },
    '❯ ',
  ]);
  const claudeLive = extractPtyLiveFromLines('claude', claudeLines, undefined, false);
  expect(claudeLive.thinkingText).toBeUndefined();
  expect(claudeLive.answerText).toBeUndefined();

  const codexLines = mkLines([
    '• Ran rg -n foo',
    '■ Conversation interrupted - use /feedback if something went wrong',
    '› ',
  ]);
  const codexLive = extractPtyLiveFromLines('codex', codexLines, undefined, false);
  expect(codexLive.thinkingText).toBeUndefined();
  expect(codexLive.answerText).toBeUndefined();

  // Narrow-pane wrapped banners (both word-wrap and mid-word hard-wrap, plus Claude wrap where line 2 starts with `Claude `)
  // must NEVER leak into thinkingText or answerText.
  const agyWordWrap = extractPtyLiveFromLines('agy', mkLines([
    '● Read(~/screenshot.png) (ctrl+o to expand)',
    { text: '  ⎿  Interrupted · What should Antigravity CLI', muted: true },
    { text: '  do instead?', muted: true },
    '────────────────────────',
    '>',
  ]), undefined, false);
  expect(agyWordWrap.thinkingText).toBeUndefined();
  expect(agyWordWrap.answerText).toBeUndefined();

  const agyHardWrap = extractPtyLiveFromLines('agy', mkLines([
    '● Read(~/screenshot.png) (ctrl+o to expand)',
    { text: '  ⎿  Interrupted · What should Antigrav', muted: true },
    { text: 'ity CLI do instead?', muted: true },
    '────────────────────────',
    '>',
  ]), undefined, false);
  expect(agyHardWrap.thinkingText).toBeUndefined();
  expect(agyHardWrap.answerText).toBeUndefined();

  const claudeWrapped = extractPtyLiveFromLines('claude', mkLines([
    '● Reading 1 file…',
    { text: '  ⎿ \u00a0Interrupted · What should', muted: true },
    { text: '  Claude do instead?', muted: true },
    '❯ ',
  ]), undefined, false);
  expect(claudeWrapped.thinkingText).toBeUndefined();
  expect(claudeWrapped.answerText).toBeUndefined();

  // Assistant prose quoting a banner example MUST preserve preceding live answer text (never drop the whole answer!).
  const agyProseExample = extractPtyLiveFromLines('agy', mkLines([
    '> 解释一下 agy 中断提示',
    '  当用户按 Esc 时终端会输出如下状态行：',
    '  ⎿  Interrupted · What should Antigravity CLI do instead?',
    '────────────────────────',
    '>',
  ]), '解释一下 agy 中断提示', false);
  expect(agyProseExample.answerText).toBe('当用户按 Esc 时终端会输出如下状态行：');
  expect(agyProseExample.thinkingText).toBeUndefined();

  const claudeProseExample = extractPtyLiveFromLines('claude', mkLines([
    '● Reading this file shows the interrupt banner format:',
    '  ⎿  Interrupted · What should Claude do instead?',
    '❯ ',
  ]), undefined, false);
  expect(claudeProseExample.answerText).toBe('Reading this file shows the interrupt banner format:');

  // Verb + number starting genuine English prose must NOT be swallowed as a Claude tool header.
  const claudeProseWithNum = extractPtyLiveFromLines('claude', mkLines([
    '● Reading 2 files at a time can help limit memory use.',
    '❯ ',
  ]), undefined, false);
  expect(claudeProseWithNum.answerText).toBe('Reading 2 files at a time can help limit memory use.');

  // Banners immediately following a non-empty user prompt (slice index 0!) and wrapped Codex suffixes must NEVER leak!
  const claudeDirectAfterPrompt = extractPtyLiveFromLines('claude', mkLines([
    '❯ 检查一下首页按钮',
    { text: '  ⎿ \u00a0Interrupted · What should Claude do instead?', muted: true },
    '❯ ',
  ]), undefined, false);
  expect(claudeDirectAfterPrompt.answerText).toBeUndefined();
  expect(claudeDirectAfterPrompt.thinkingText).toBeUndefined();

  const codexDirectWrapped = extractPtyLiveFromLines('codex', mkLines([
    '› 检查一下首页按钮',
    '■ Conversation interrupted - use /feedback if something went',
    'wrong',
    '› ',
  ]), undefined, false);
  expect(codexDirectWrapped.answerText).toBeUndefined();
  expect(codexDirectWrapped.thinkingText).toBeUndefined();
});

it('extractPtyBgTasks detects Claude/agy/Codex background script footers while rejecting conversation prose', () => {
  // Real Claude Code idle footer with 1 running background shell (matches user screenshot!).
  const claude1 = extractPtyBgTasks('claude', mkLines([
    '● 已启动后台测试脚本。',
    '────────────────────────────────────────────────────────────────────────────',
    '❯ ',
    '────────────────────────────────────────────────────────────────────────────',
    'G:\\H5-game\\Godot\\xia-kan  main* +9865 -1267 ?222',
    '5h ━━━ 29% ↺2h37m | 7d ━━━ 4% ↺6d20h | ctx ━━━',
    'Opus 5.5 (high) · 5h49m · $9.03 · 123.5M tokens · +247 -0',
    '▸▸ bypass permissions on · 1 shell · ↓ to manage',
  ]), false);
  expect(claude1).toEqual({ count: 1, label: '1 shell', footerClear: false });

  // Multiple background scripts + monitor; local agents are NOT counted as background scripts.
  const claudeMulti = extractPtyBgTasks('claude', mkLines([
    '──────────────────────────────',
    '▸▸ accept edits on · 2 shells, 1 monitor, 1 local agent · ↓ to manage',
  ]), false);
  expect(claudeMulti).toEqual({ count: 3, label: '2 shells · 1 monitor', footerClear: false });

  // Clean Claude idle footer confirms zero background shells.
  const claudeClear = extractPtyBgTasks('claude', mkLines([
    '● 上面对话里提到 1 shell · ↓ to manage 只是示例说明，不应误报。',
    '──────────────────────────────',
    '❯ ',
    '──────────────────────────────',
    '▸▸ bypass permissions on (shift+tab to cycle)',
  ]), false);
  expect(claudeClear).toEqual({ count: 0, footerClear: true });

  // Only a local agent (no shell) -> count 0, and footerClear is false because ↓ to manage is present.
  const claudeAgentOnly = extractPtyBgTasks('claude', mkLines([
    '──────────────────────────────',
    '▸▸ bypass permissions on · 1 local agent · ↓ to manage',
  ]), false);
  expect(claudeAgentOnly).toEqual({ count: 0, footerClear: false });

  // Alternate screen (vim/less) returns neutral state.
  expect(extractPtyBgTasks('claude', mkLines(['▸▸ bypass permissions on · 1 shell · ↓ to manage']), true))
    .toEqual({ count: 0, footerClear: false });

  // Antigravity live background command row beneath prompt box.
  const agyBg = extractPtyBgTasks('agy', mkLines([
    '────────────────────────────────────────────────────────────────────────────',
    '>',
    '────────────────────────────────────────────────────────────────────────────',
    '  ● [15:35:44] pnpm exec wrangler dev running',
    '────────────────────────────────────────────────────────────────────────────',
    '? for shortcuts                                      auto · Gemini 4 Neon · xhigh',
  ]), false);
  expect(agyBg).toEqual({ count: 1, label: 'pnpm exec wrangler dev', footerClear: false });

  // Codex background terminal indicator.
  const codexBg = extractPtyBgTasks('codex', mkLines([
    '› ',
    '  2 background terminals running · /ps to view',
  ]), false);
  expect(codexBg).toEqual({ count: 2, label: '2 background terminals', footerClear: false });

  // Regression: Codex prose mentioning "2 background terminals" MUST NOT be swallowed by FOOTER_NOISE_RE or counted!
  const codexProseLines = mkLines([
    '• The deployment has 2 background terminals and 1 service.',
    '› ',
  ]);
  expect(extractPtyLiveFromLines('codex', codexProseLines, undefined, false).answerText)
    .toBe('The deployment has 2 background terminals and 1 service.');
  expect(extractPtyBgTasks('codex', codexProseLines, false).count).toBe(0);

  // Regression: multi-line terminal drafts, promptless prose, and wrapped LiveTail lines MUST NOT false-positive or be swallowed!
  expect(extractPtyBgTasks('codex', mkLines([
    '› Please check:',
    '  2 background terminals',
  ]), false).count).toBe(0);
  expect(extractPtyBgTasks('codex', mkLines([
    '› Please check:',
    '  2 background terminals running',
  ]), false).count).toBe(0);
  expect(extractPtyBgTasks('agy', mkLines([
    '2 background tasks',
  ]), false).count).toBe(0);
  expect(extractPtyBgTasks('agy', mkLines([
    '────────────────────────────────────────',
    '> Please check:',
    '  2 background tasks',
    '────────────────────────────────────────',
    '? for shortcuts',
  ]), false).count).toBe(0);
  const codexWrappedProse = mkLines([
    '• Currently there are',
    '2 background terminals running on port 3000 and 3001.',
    '› ',
  ]);
  expect(extractPtyLiveFromLines('codex', codexWrappedProse, undefined, false).answerText)
    .toBe('Currently there are\n2 background terminals running on port 3000 and 3001.');
});

it('extracts Claude fullscreen (alternate screen) AskUserQuestion through real xterm buffer with ConPTY padded wraps, ☒ tabs, inline Type something., and no-hint Review screen', async () => {
  const cols = 120;
  const rows = 36;
  const term = new HeadlessTerminal({ cols, rows, scrollback: 200, allowProposedApi: true });
  const write = (d: string) => new Promise<void>((r) => term.write(d, r));
  const padRow = (s: string, visualCols: number) => s + ' '.repeat(Math.max(0, cols - visualCols));
  const cjkLen = (s: string) => [...s].reduce((n, ch) => n + (/[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(ch) ? 2 : 1), 0);
  const fullRow = (s: string) => padRow(s, cjkLen(s));

  try {
    // 1. Enter alternate screen (\x1b[?1049h) and paint Q1 with ConPTY-style full-width padded rows (no \r\n between rows,
    //    forcing `line.isWrapped === true` on unrelated rows just like real Windows ConPTY + Claude Code fullscreen).
    const rule = '─'.repeat(cols);
    const q1Screen =
      '\x1b[?1049h\x1b[2J\x1b[19;1H'
      + fullRow('● 我看了视频，这次的难看主要来自早就有的品质整件换色。 · summary')
      + rule
      + fullRow('←  ☐ 品质表现  ☐ 光武光晕  ✔ Submit  →')
      + ' '.repeat(cols)
      + fullRow('│ 用户，视频里难看的主要原因是「品质整件换色」。接下来走哪个方向？')
      + ' '.repeat(cols)
      + fullRow('❯ 1. 取消世界里的换色（推荐）')
      + `\x1b[38;2;153;153;153m${fullRow('     骑士和武器身上不再换色，扫光和描边也关掉。')}\x1b[m`
      + fullRow('  2. 收敛换色，先出样张')
      + `\x1b[38;2;153;153;153m${fullRow('     保留换色，只给金属件最亮层加品质色。')}\x1b[m`
      + fullRow('  3. 先关默认，等粒子一起看')
      + `\x1b[38;2;153;153;153m${fullRow('  4. Type something.')}\x1b[m`
      + rule
      + fullRow('  5. Chat about this')
      + ' '.repeat(cols)
      + `\x1b[38;2;153;153;153m${fullRow('Enter to select · Tab/Arrow keys to navigate · Esc to cancel')}\x1b[m`;
    await write(q1Screen);

    // Confirm xterm genuinely marked the ConPTY-padded rows as `isWrapped === true` inside alternate screen.
    expect(term.buffer.active.type).toBe('alternate');
    expect(term.buffer.active.getLine(20)?.isWrapped).toBe(true);

    const snap1 = readTermBufferSnapshot(term.buffer.active, term.rows);
    expect(snap1.isAlternate).toBe(true);
    const parsedQ1 = extractPtyInteractivePrompt('claude', snap1.lines, snap1.isAlternate);
    expect(parsedQ1).not.toBeNull();
    expect(parsedQ1?.mode).toBe('select');
    expect(parsedQ1?.title).toBe('用户，视频里难看的主要原因是「品质整件换色」。接下来走哪个方向？');
    expect(parsedQ1?.subtitle).toBe('←  ☐ 品质表现  ☐ 光武光晕  ✔ Submit  →');
    expect(parsedQ1?.options).toHaveLength(5);
    expect(parsedQ1?.options[0]).toMatchObject({
      number: '1',
      label: '取消世界里的换色',
      recommended: true,
      selected: true,
      description: '骑士和武器身上不再换色，扫光和描边也关掉。',
    });
    expect(parsedQ1?.options[3]).toMatchObject({ number: '4', label: 'Type something.', isWriteIn: true, inlineWriteIn: true });
    expect(parsedQ1?.options[4]).toMatchObject({ number: '5', label: 'Chat about this', selected: false });
    expect(parsedQ1?.actions.map(a => a.id)).toEqual(['prev', 'next', 'cancel']);
    // Alternate-screen LiveTail, prompt draft, and bg tasks remain strictly neutral.
    expect(extractPtyLiveFromLines('claude', snap1.lines, undefined, snap1.isAlternate)).toEqual({});
    expect(extractPtyPromptState('claude', snap1.lines, snap1.isAlternate)).toEqual({ found: false, draft: null });
    expect(extractPtyBgTasks('claude', snap1.lines, snap1.isAlternate)).toEqual({ count: 0, footerClear: false });

    // 2. Cursor moves onto `4. Type something.` (inline write-in with navigation hint still present):
    //    must switch to `write-in` mode with `writeInBackKey: 'up'` so Back never cancels the whole dialog.
    const inlineWriteInScreen =
      '\x1b[2J\x1b[21;1H'
      + rule
      + fullRow('←  ☐ 品质表现  ☐ 光武光晕  ✔ Submit  →')
      + ' '.repeat(cols)
      + fullRow('│ 接下来走哪个方向？')
      + ' '.repeat(cols)
      + fullRow('  1. 取消世界里的换色（推荐）')
      + fullRow('  2. 收敛换色，先出样张')
      + fullRow('  3. 先关默认，等粒子一起看')
      + fullRow('❯ 4. Type something.')
      + rule
      + fullRow('  5. Chat about this')
      + ' '.repeat(cols)
      + fullRow('Enter to select · Tab/Arrow keys to navigate · Esc to cancel');
    await write(inlineWriteInScreen);
    const snapWI = readTermBufferSnapshot(term.buffer.active, term.rows);
    const parsedWI = extractPtyInteractivePrompt('claude', snapWI.lines, snapWI.isAlternate);
    expect(parsedWI?.mode).toBe('write-in');
    expect(parsedWI?.writeInText).toBe('');
    expect(parsedWI?.writeInBackKey).toBe('up');
    expect(parsedWI?.title).toBe('接下来走哪个方向？');

    // 3. Q2 with answered `☒` tab icon: tab bar MUST stay in `subtitle`, never hijack `title`.
    const q2Screen =
      '\x1b[2J\x1b[24;1H'
      + rule
      + fullRow('←  ☒ 品质表现  ☐ 光武光晕  ✔ Submit  →')
      + ' '.repeat(cols)
      + fullRow('枪头那圈柔边的光武光晕，要不要另开一个包改成像素硬边？')
      + ' '.repeat(cols)
      + fullRow('❯ 1. 开包改硬边（推荐）')
      + `\x1b[38;2;153;153;153m${fullRow('     光晕改成按像素格量化的硬边亮环。')}\x1b[m`
      + fullRow('  2. 先不动')
      + fullRow('  3. Type something.')
      + rule
      + fullRow('  4. Chat about this')
      + ' '.repeat(cols)
      + fullRow('Enter to select · Tab/Arrow keys to navigate · Esc to cancel');
    await write(q2Screen);
    const snapQ2 = readTermBufferSnapshot(term.buffer.active, term.rows);
    const parsedQ2 = extractPtyInteractivePrompt('claude', snapQ2.lines, snapQ2.isAlternate);
    expect(parsedQ2?.mode).toBe('select');
    expect(parsedQ2?.title).toBe('枪头那圈柔边的光武光晕，要不要另开一个包改成像素硬边？');
    expect(parsedQ2?.subtitle).toBe('←  ☒ 品质表现  ☐ 光武光晕  ✔ Submit  →');

    // 4. Claude `✔ Submit` Review screen with indented `│ ●` / ` ●` bullets and NO trailing hint bar!
    const reviewScreen =
      '\x1b[2J\x1b[22;1H'
      + fullRow('● 我看了视频，这次的难看主要来自早就有的品质整件换色。 · summary')
      + rule
      + fullRow('←  ☒ 品质表现  ☒ 光武光晕  ✔ Submit  →')
      + ' '.repeat(cols)
      + fullRow('Review your answers')
      + ' '.repeat(cols)
      + fullRow(' │ ● 用户，视频里难看的主要原因是「品质整件换色」。接下来走哪个方向？')
      + fullRow('   → 取消世界里的换色（推荐）')
      + fullRow(' ● 枪头那圈柔边的光武光晕，要不要另开一个包改成像素硬边？')
      + fullRow('   → 开包改硬边（推荐）')
      + ' '.repeat(cols)
      + fullRow('Ready to submit your answers?')
      + ' '.repeat(cols)
      + fullRow('❯ 1. Submit answers')
      + fullRow('  2. Cancel');
    await write(reviewScreen);
    const snapRev = readTermBufferSnapshot(term.buffer.active, term.rows);
    const parsedRev = extractPtyInteractivePrompt('claude', snapRev.lines, snapRev.isAlternate);
    expect(parsedRev?.mode).toBe('review');
    expect(parsedRev?.title).toBe('Review your answers');
    expect(parsedRev?.subtitle).toContain('←  ☒ 品质表现  ☒ 光武光晕  ✔ Submit  →');
    expect(parsedRev?.subtitle).toContain('品质整件换色');
    expect(parsedRev?.subtitle).toContain('开包改硬边');
    expect(parsedRev?.subtitle).toContain('Ready to submit your answers?');
    expect(parsedRev?.options).toMatchObject([
      { number: '1', label: 'Submit answers', selected: true, isSubmit: true },
      { number: '2', label: 'Cancel', selected: false },
    ]);
    expect(parsedRev?.actions.map(a => a.id)).toEqual(['prev', 'next', 'submit', 'cancel']);

    // 5. Normal fullscreen working/idle screen with statusLine after submit MUST return null.
    const idleAfterSubmit =
      '\x1b[2J\x1b[27;1H'
      + fullRow('● Answered Claude\'s questions:')
      + fullRow('  ⎿  · 接下来走哪个方向？ → 取消世界里的换色（推荐）')
      + fullRow('* Polishing… (3m 5s · ↓ 2.6k tokens)')
      + rule
      + fullRow('❯ ')
      + rule
      + fullRow('  G:\\Workspace\\agent-workbench  main')
      + fullRow('  5h ━━━━━━━━━━  30% ↻2h41m  │  ctx ━━━━━━━━━━   7% /1.0M')
      + fullRow('  Opus 5.5 (high) · 8h38m · $18.04')
      + fullRow('  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt');
    await write(idleAfterSubmit);
    const snapIdle = readTermBufferSnapshot(term.buffer.active, term.rows);
    expect(extractPtyInteractivePrompt('claude', snapIdle.lines, snapIdle.isAlternate)).toBeNull();
  } finally {
    term.dispose();
  }
});

it('handles Claude single-question tab badges, ASCII (推荐), normal-screen wrap guards, and anti-false-positive review guards', async () => {
  // Single-question Claude layout with ` ☐ D9–D14` badge and ASCII `(推荐)` suffix.
  const singleQ = mkLines([
    '────────────────────────────────────────────────────────────────────────────────',
    ' ☐ D9–D14',
    '',
    '│ D6 和 D15 我按建议记为已定。D9 和 D10–D14',
    '│ 是不是也按方案里的建议一起定？',
    '',
    '❯ 1. 全部按建议定(推荐)',
    { text: '     D9–D15 全部记为已定', muted: true },
    '  2. 只定 D6、D15',
    '  3. Type something.',
    '────────────────────────────────────────────────────────────────────────────────',
    '  4. Chat about this',
    '',
    'Enter to select · ↑/↓ to navigate · Esc to cancel',
  ]);
  const parsedSingle = extractPtyInteractivePrompt('claude', singleQ, true);
  expect(parsedSingle?.mode).toBe('select');
  expect(parsedSingle?.title).toBe('D6 和 D15 我按建议记为已定。D9 和 D10–D14是不是也按方案里的建议一起定？');
  expect(parsedSingle?.subtitle).toBe('☐ D9–D14');
  expect(parsedSingle?.options[0]).toMatchObject({ label: '全部按建议定', recommended: true, selected: true });

  // Codex fullscreen (alternate screen) request_user_input also extracts cleanly.
  const codexAlt = extractPtyInteractivePrompt('codex', mkLines([
    'Question 1/2 (1 unanswered)',
    'Target runtime environment?',
    '› 1. Node 22 (Recommended)',
    '  2. Bun',
    'tab to add notes | enter to submit answer | esc to interrupt',
  ]), true);
  expect(codexAlt?.mode).toBe('select');
  expect(codexAlt?.progress).toEqual({ current: 1, total: 2 });

  // Anti-false-positive: ordinary Markdown prose mentioning `Review your answers` + numbered list without tab bar or
  // `Ready to submit your answers?` MUST NOT match `detectClaudeReviewHint`.
  expect(extractPtyInteractivePrompt('claude', mkLines([
    'Review your answers',
    '> 1. Submit answers',
    '  2. Cancel',
  ]), false)).toBeNull();

  // Anti-false-positive: Claude fullscreen `/config`, `/resume`, and scrolled-up `Waiting for your answer (ctrl+End) ↓`
  // overlays MUST NOT falsely open an AskUserQuestion card.
  expect(extractPtyInteractivePrompt('claude', mkLines([
    '────────────────────────────────────────────────────────────────────────────────',
    'Settings:  Config   Status   Usage',
    '❯ 1. Auto-compact enabled   true',
    '  2. Verbose output         false',
    'Enter to change · Tab to cycle · Esc to cancel',
  ]), true)).toBeNull();
  expect(extractPtyInteractivePrompt('claude', mkLines([
    '────────────────────────────────────────────────────────────────────────────────',
    'Resume Session',
    '❯ 1. 修复全屏提问卡片 (2m ago)',
    '  2. 核对数值基线 (1h ago)',
    'Enter to resume · ↑/↓ to navigate · Esc to cancel',
  ]), true)).toBeNull();
  expect(extractPtyInteractivePrompt('claude', mkLines([
    '────────────────────────────────────────────────────────────────────────────────',
    '←  ☐ 品质表现  ☐ 光武光晕  ✔ Submit  →',
    '│ 接下来走哪个方向？',
    '❯ 1. 取消世界里的换色（推荐）',
    '  2. Type something.',
    '──────────────────── Waiting for your answer (ctrl+End) ↓ ────────────────────',
  ]), true)).toBeNull();

  // Normal-screen `readTermBufferSnapshot`: genuine soft-wrapped long line merges, while ConPTY padded row / rule does not.
  const term = new HeadlessTerminal({ cols: 40, rows: 12, scrollback: 50, allowProposedApi: true });
  const write = (d: string) => new Promise<void>((r) => term.write(d, r));
  try {
    await write('A'.repeat(40) + 'BBBBB\r\n'); // genuine soft-wrap (0 trailing spaces)
    await write('short' + ' '.repeat(35) + 'next-after-pad\r\n'); // ConPTY space-padded row (35 trailing spaces)
    await write('─'.repeat(40) + 'after-rule\r\n'); // full-width horizontal rule
    const snap = readTermBufferSnapshot(term.buffer.active, term.rows);
    expect(snap.isAlternate).toBe(false);
    expect(snap.lines.map((l) => l.text)).toEqual([
      'A'.repeat(40) + 'BBBBB',
      'short',
      'next-after-pad',
      '─'.repeat(40),
      'after-rule',
    ]);
  } finally {
    term.dispose();
  }
});

it('extractPtyInteractivePrompt: parses Pi arrow-navigated confirm/select pickers with Pi status footer', () => {
  const piConfirm = extractPtyInteractivePrompt('pi', mkLines([
    '────────────────────────────────────────────────────────',
    '',
    ' Configure github MCP in .pi/mcp.json?',
    '',
    ' → Yes',
    '   No',
    '',
    ' ↑↓ navigate  enter select  escape/ctrl+c cancel',
    '',
    '────────────────────────────────────────────────────────',
    '↑685.5k ↓122.9k $0.000                  gemini-4-neon (main)',
  ]), false);
  expect(piConfirm).not.toBeNull();
  expect(piConfirm?.mode).toBe('select');
  expect(piConfirm?.title).toBe('Configure github MCP in .pi/mcp.json?');
  expect(piConfirm?.selectedIndex).toBe(0);
  expect(piConfirm?.options.map((o) => ({ label: o.label, selected: o.selected }))).toEqual([
    { label: 'Yes', selected: true },
    { label: 'No', selected: false },
  ]);
  expect(piConfirm?.actions.some((a) => a.id === 'cancel' && a.key === 'esc')).toBe(true);

  // Mixed labels (first matches `yes\b.*`, second does not) + default 2-line Pi footer (`pwd` + stats).
  const piMixed = extractPtyInteractivePrompt('pi', mkLines([
    '────────────────────────────────────────────────────────',
    '',
    ' Replace existing settings?',
    '',
    ' → Yes, overwrite settings.json',
    '   Keep existing file',
    '',
    ' ↑↓ navigate  enter save  escape/ctrl+c cancel',
    '',
    '────────────────────────────────────────────────────────',
    'G:/Workspace/agent-workbench (main)',
    '↑12.4k ↓2.1k $0.000                     gemini-4-neon',
  ]), false);
  expect(piMixed).not.toBeNull();
  expect(piMixed?.mode).toBe('select');
  expect(piMixed?.options.map((o) => o.label)).toEqual([
    'Yes, overwrite settings.json',
    'Keep existing file',
  ]);

  // Ordinary Pi prose without shortcut hint bar must NOT trigger QuestionCard.
  expect(extractPtyInteractivePrompt('pi', mkLines([
    'Should we proceed?',
    ' → Yes',
    '   No',
  ]), false)).toBeNull();
});

it('extractPtyInteractivePrompt: parses Windows Claude ASCII [ ] single-question badge, multi-line gutter title, and ASCII multi-question tabs', () => {
  const winSingle = extractPtyInteractivePrompt('claude', mkLines([
    '────────────────────────────────────────────────────────────────────────────────────────────────────',
    ' [ ] 重生成限制',
    '',
    { text: '│ 第 2 条：新用户（没做过动画、没付过费）反复重生成角色时，余额跌破第一个动画的价格就不再给「继续」', muted: true },
    { text: '│ 按钮，只能「用这个角色做动画」或「买积分继续重生成」。要这样改成硬限制吗？', muted: true },
    '',
    '> 1. 改成硬限制 (Recommended)',
    { text: '     39 人里 25 人是看到提醒后点了继续，最后做不起动画。已付费用户不受影响', muted: true },
    { text: '  2. 保留继续，只改文案', muted: true },
    { text: '     还是可以继续，但把「用这个角色做动画」放成主按钮，提醒措辞更强', muted: true },
    { text: '  3. 这条先不做', muted: true },
    { text: '     只做第 1 条埋点和第 3 条一键出待机动画', muted: true },
    { text: '  4. Type something.', muted: true },
    '────────────────────────────────────────────────────────────────────────────────────────────────────',
    '  5. Chat about this',
    { text: 'Enter to select · ↑/↓ to navigate · Esc to cancel', muted: true },
  ]), true);

  expect(winSingle).not.toBeNull();
  expect(winSingle?.mode).toBe('select');
  expect(winSingle?.title).toBe(
    '第 2 条：新用户（没做过动画、没付过费）反复重生成角色时，余额跌破第一个动画的价格就不再给「继续」按钮，只能「用这个角色做动画」或「买积分继续重生成」。要这样改成硬限制吗？',
  );
  expect(winSingle?.subtitle).toBe('[ ] 重生成限制');
  expect(winSingle?.selectedIndex).toBe(0);
  expect(winSingle?.options).toMatchObject([
    { index: 0, number: '1', label: '改成硬限制', recommended: true, selected: true, description: '39 人里 25 人是看到提醒后点了继续，最后做不起动画。已付费用户不受影响' },
    { index: 1, number: '2', label: '保留继续，只改文案', selected: false, description: '还是可以继续，但把「用这个角色做动画」放成主按钮，提醒措辞更强' },
    { index: 2, number: '3', label: '这条先不做', selected: false, description: '只做第 1 条埋点和第 3 条一键出待机动画' },
    { index: 3, number: '4', label: 'Type something.', isWriteIn: true, inlineWriteIn: true, selected: false },
    { index: 4, number: '5', label: 'Chat about this', selected: false },
  ]);

  const winMultiTabs = extractPtyInteractivePrompt('claude', mkLines([
    '────────────────────────────────────────────────────────────────────────────────',
    '←  [x] 品质表现  [ ] 光武光晕  √ Submit  →',
    '',
    '│ 枪头那圈柔边的光武光晕，要不要改成像素硬边？',
    '',
    '> 1. 开包改硬边 (Recommended)',
    '  2. 先不动',
    'Enter to select · Tab/Arrow keys to navigate · Esc to cancel',
  ]), true);
  expect(winMultiTabs?.mode).toBe('select');
  expect(winMultiTabs?.title).toBe('枪头那圈柔边的光武光晕，要不要改成像素硬边？');
  expect(winMultiTabs?.subtitle).toBe('←  [x] 品质表现  [ ] 光武光晕  √ Submit  →');
});
