import { describe, expect, it } from 'vitest';
import { dedupeLiveAnswer, extractPtyLiveFromLines } from '../../../shared/ptyLive.ts';
import { createLiveStitcher, liveTextToMarkdown, stitchLines } from './liveText.ts';

const viewport = (rows: string[], height: number) =>
  rows.slice(-height).map((text, i) => ({ startRow: i, text }));

describe('createLiveStitcher', () => {
  for (const [agent, prompt, marker] of [['claude', '❯', '⏺ '], ['codex', '›', '• '], ['agy', '>', '']] as const) {
    it(`keeps the whole ${agent} reply after its first row scrolls out`, () => {
      const stitcher = createLiveStitcher();
      const screen = [`${prompt} 你好`, `${marker || '  '}开头第一行正文`];
      let text = '';
      for (let i = 2; i <= 60; i++) {
        text = stitcher.push(extractPtyLiveFromLines(agent, viewport(screen, 20), '你好')).answerText ?? '';
        screen.push(i % 5 === 0 ? '' : `  第 ${i} 行正文内容`);
      }
      text = stitcher.push(extractPtyLiveFromLines(agent, viewport(screen, 20), '你好')).answerText ?? '';
      expect(text.startsWith('开头第一行正文')).toBe(true);
      expect(text.split('\n').filter((l) => l.trim())).toHaveLength(1 + 59 - 12);
      expect(text).toContain('第 59 行正文内容');
    });
  }

  it('starts over at a tool boundary and never shows a reply whose beginning was not seen', () => {
    const stitcher = createLiveStitcher();
    stitcher.push({ answerText: '前一段回复的内容文字' });
    expect(stitcher.push({ boundary: true }).answerText).toBeUndefined();
    expect(stitcher.push({ continuation: '工具输出的第一行\n工具输出的第二行' }).answerText).toBeUndefined();
  });

  it('survives a half-drawn frame and marks a gap only after repeated misses', () => {
    const stitcher = createLiveStitcher();
    stitcher.push({ answerText: '第一行的正文内容\n第二行的正文内容\n第三行的正文内容\n第四行的正文内容\n第五行的正文内容' });
    expect(stitcher.push({ continuation: '完全无关的一行内容' }).answerText).toContain('第五行的正文内容');
    let last = '';
    for (let i = 0; i < 8; i++) last = stitcher.push({ continuation: '跳过之后的新内容' }).answerText ?? '';
    expect(last).toBe('第一行的正文内容\n第二行的正文内容\n第三行的正文内容\n第四行的正文内容\n第五行的正文内容\n\n\u2060…\n\n跳过之后的新内容');
  });

  it('keeps the full first row when the viewport starts inside a wrapped row', () => {
    expect(stitchLines(['很长的一行前半段后半段内容', '下一行完整内容'], ['后半段内容', '下一行完整内容', '新行'])).toEqual([
      '很长的一行前半段后半段内容', '下一行完整内容', '新行',
    ]);
  });
});

describe('stitching real repaint noise', () => {
  it('ignores blank rows that a repaint adds or drops', () => {
    expect(stitchLines(['标题一行内容', '', '第二行内容', '', '', '第三行内容', '3'], ['第二行内容', '第三行内容', '3. 新的一项'])).toEqual([
      '标题一行内容', '', '第二行内容', '第三行内容', '3. 新的一项',
    ]);
  });

  it('never appends unanchored rows while a tool is running', () => {
    const stitcher = createLiveStitcher();
    const reply = Array.from({ length: 20 }, (_, i) => `叙述第 ${i} 行的内容`).join('\n');
    const log = Array.from({ length: 25 }, (_, i) => `  ✓ test case number ${i} passed`).join('\n');
    stitcher.push({ answerText: reply });
    for (let i = 0; i < 30; i++) expect(stitcher.push({ continuation: log }, 'tool-1').answerText).toBe(reply);
    // The log is still on screen while the model thinks about it.
    for (let i = 0; i < 30; i++) expect(stitcher.push({ continuation: log }).answerText).toBe(reply);
  });

  it('does not join tool output that repeats the end of the reply', () => {
    const stitcher = createLiveStitcher();
    const reply = '第一行的正文内容\n第二行的正文内容\n第三行的正文内容\n报告目录：/tmp/report\n当前版本：1.2.3';
    stitcher.push({ answerText: reply });
    const log = '报告目录：/tmp/report\n当前版本：1.2.3\nstderr: cannot open file\nstderr: exit 1';
    expect(stitcher.push({ continuation: log }, 'tool-1').answerText).toBe(reply);
    expect(stitcher.push({ continuation: log }).answerText).toBe(reply);
  });

  it('keeps a second tool out of a reply that started while the first tool state was still set', () => {
    const stitcher = createLiveStitcher();
    const reply = '第一行的正文内容\n第二行的正文内容\n第三行的正文内容\n报告目录：/tmp/report\n当前版本：1.2.3';
    const log = '报告目录：/tmp/report\n当前版本：1.2.3\nstderr: cannot open file\nstderr: exit 1';
    stitcher.push({ answerText: reply }, 'tool-1');
    stitcher.push({ answerText: reply });
    expect(stitcher.push({ continuation: log }, 'tool-1').answerText).toBe(reply);
    expect(stitcher.push({ continuation: log }).answerText).toBe(reply);
  });

  it('seals a reply when the next tool starts without an idle sample in between', () => {
    const stitcher = createLiveStitcher();
    const reply = Array.from({ length: 6 }, (_, i) => `叙述第 ${i} 行的内容文字`).join('\n');
    const log = Array.from({ length: 8 }, (_, i) => `stderr line number ${i}`).join('\n');
    stitcher.push({ answerText: reply }, 'tool-1');
    stitcher.push({ continuation: log }, 'tool-2');
    for (let i = 0; i < 20; i++) expect(stitcher.push({ continuation: log }).answerText).toBe(reply);
  });

  it('keeps following a reply made of a few long wrapped paragraphs', () => {
    const stitcher = createLiveStitcher();
    const rows = ['第一段', '第二段', '第三段', '第四段'].map((name) => name + '很长的正文内容'.repeat(20));
    stitcher.push({ answerText: rows.join('\n') });
    const grown = `${rows[3]}继续增长的部分`;
    expect(stitcher.push({ continuation: [rows[1], rows[2], grown].join('\n') }).answerText).toBe([...rows.slice(0, 3), grown].join('\n'));
    expect(stitcher.push({ continuation: [rows[2], grown, '新的一行'].join('\n') }).answerText).toBe([...rows.slice(0, 3), grown, '新的一行'].join('\n'));
  });

  it('shows only what Pi writes after its last painted tool block', () => {
    const block = ['$ npm test', 'stderr: cannot open file', '', 'Took 1.2s'].map((text, i) => ({ startRow: i, text, filled: true }));
    const reply = [{ startRow: 5, text: '' }, { startRow: 6, text: 'stderr: cannot open file' }, { startRow: 7, text: '测试没有通过。' }];
    expect(extractPtyLiveFromLines('pi', block)).toEqual({ boundary: true, painted: true });
    expect(extractPtyLiveFromLines('pi', [...block, ...reply]).answerText).toBe('stderr: cannot open file\n测试没有通过。');
  });

  it('does not repeat a screenful when some rows were repainted differently', () => {
    const stitcher = createLiveStitcher();
    const rows = Array.from({ length: 12 }, (_, i) => `第 ${i} 行的正文内容文字`);
    stitcher.push({ answerText: rows.join('\n') });
    const visible = ['重排之后的表格一行', ...rows.slice(3, 6), rows[6].slice(0, 6), ...rows.slice(6), '新的一行内容'];
    let text = '';
    for (let i = 0; i < 8; i++) text = stitcher.push({ continuation: visible.join('\n') }).answerText ?? '';
    expect(text).toBe([...rows.slice(0, 3), ...visible.slice(1)].join('\n'));
  });

  it('shows only the visible Pi rows when the theme paints no blocks', () => {
    const rows = Array.from({ length: 8 }, (_, i) => `没有背景色的第 ${i} 行`);
    const frame = (from: number) => ({ answerText: rows.slice(from).join('\n'), continuation: rows.slice(from).join('\n') });
    const plain = createLiveStitcher();
    plain.push(frame(0));
    expect(plain.push(frame(3)).answerText).toBe(rows.slice(3).join('\n'));
    const painted = createLiveStitcher();
    painted.push({ boundary: true, painted: true });
    painted.push(frame(0));
    expect(painted.push(frame(3)).answerText).toBe(rows.join('\n'));
  });

  it('marks a gap when two sections only share their checklist', () => {
    const list = ['检查一：备份是否完整', '检查二：权限是否正确', '检查三：日志是否干净'];
    const first = ['第一节的标题文字', ...list, '第一节独有内容甲', '第一节独有内容乙', '第一节独有内容丙'];
    const second = ['第二节的标题文字', ...list, '第二节独有内容'];
    const stitcher = createLiveStitcher();
    stitcher.push({ answerText: first.join('\n') });
    let text = '';
    for (let i = 0; i < 8; i++) text = stitcher.push({ continuation: second.join('\n') }).answerText ?? '';
    for (const row of [...first, ...second]) expect(text).toContain(row);

    // The row that ends the first section is visible, but above the shared rows, so it would be cut.
    const other = createLiveStitcher();
    other.push({ answerText: ['第一节的标题文字', ...list, '专属指令：先停服务'].join('\n') });
    const visible = ['专属指令：先停服务', ...second].join('\n');
    for (let i = 0; i < 8; i++) text = other.push({ continuation: visible }).answerText ?? '';
    expect(text).toContain('专属指令：先停服务');
    expect(text).toContain('第二节的标题文字');
  });

  it('follows one paragraph that is taller than the screen', () => {
    const text = Array.from({ length: 400 }, (_, i) => `第${i}句正文，`).join('');
    for (const [cols, rows] of [[38, 2], [38, 4], [58, 16]]) {
      const stitcher = createLiveStitcher();
      let shown = '';
      for (let end = 20; end <= text.length; end += 17) {
        const visible = Math.ceil(end / cols) <= rows ? 0 : (Math.ceil(end / cols) - rows) * cols;
        shown = stitcher.push(visible ? { continuation: text.slice(visible, end) } : { answerText: text.slice(0, end) }).answerText ?? '';
        expect(shown).toBe(text.slice(0, end));
      }
    }
  });

  it('keeps an ellipsis the agent wrote itself', () => {
    const text = '下面复述提示\n\n…\n\n保留原始文件并检查备份。';
    expect(dedupeLiveAnswer(text, [{ id: 'a', kind: 'assistant', text: '保留原始文件并检查备份。' }])).toBe(text);
  });

  it('resumes a reply that started before the tool state was cleared', () => {
    const stitcher = createLiveStitcher();
    const rows = Array.from({ length: 12 }, (_, i) => `回答第 ${i} 行的内容`);
    stitcher.push({ answerText: rows.slice(0, 8).join('\n') }, 'tool-1');
    expect(stitcher.push({ continuation: rows.slice(2, 10).join('\n') }, 'tool-1').answerText).toBe(rows.slice(0, 8).join('\n'));
    expect(stitcher.push({ continuation: rows.slice(4).join('\n') }).answerText).toBe(rows.join('\n'));
  });

  it('does not join two tables on a repeated border', () => {
    const border = '├──────────┼──────────┤';
    expect(stitchLines(['开头第一行文字', '│ 名称 │ 值 │', border], [border, '│ 完全不同 │ 新的 │', '结尾无关内容'])).toBeNull();
  });

  it('keeps every copy of repeated rows', () => {
    const tip = '提醒：请先备份再继续';
    expect(stitchLines(['开头一行内容', tip, tip, tip], [tip, tip, tip, '新的一行内容'])).toEqual(['开头一行内容', tip, tip, tip, '新的一行内容']);
    expect(stitchLines(['开头一行内容', tip, tip, tip], [tip, tip, '新的一行内容'])).toEqual(['开头一行内容', tip, tip, tip, '新的一行内容']);
  });

  it('lets a committed reply be cut from before the gap marker', () => {
    const old = '旧回答的第一行内容\n旧回答的第二行内容';
    expect(dedupeLiveAnswer(`${old}\n\n\u2060…\n\n新回答的内容文字`, [{ id: 'a', kind: 'assistant', text: old }])).toBe('\u2060…\n\n新回答的内容文字');
    const whole = `${old}\n中间没有采到的一行\n后半段第一行内容\n后半段第二行内容`;
    expect(dedupeLiveAnswer(`${old}\n\n\u2060…\n\n后半段第一行内容\n后半段第二行内容`, [{ id: 'a', kind: 'assistant', text: whole }])).toBeUndefined();
  });

  it('keeps a Claude reply that quotes tool glyphs or a prompt', () => {
    const rows = ['❯ 你好', '⏺ 工具行长这样：', '', '  第一步', '  第二步', '  ⎿ 普通正文', '  ' + '─'.repeat(20), '  ❯ git status', '  结尾说明'];
    const text = extractPtyLiveFromLines('claude', viewport(rows, 20), '你好').answerText;
    expect(text).toContain('⎿ 普通正文');
    expect(text).toContain('结尾说明');
  });

  it('drops a stray status fragment instead of gluing a screenful onto it', () => {
    const stitcher = createLiveStitcher();
    stitcher.push({ answerText: '7  22' });
    expect(stitcher.push({ continuation: '一\n二\n三\n四' }).answerText).toBeUndefined();
  });

  it('does not show Claude tool output titled by its description as a reply', () => {
    const rows = ['❯ 你好', '⏺ Running the tests · 3s', '  ⎿  $ npm test', '     1 + const a = 1;'];
    expect(extractPtyLiveFromLines('claude', viewport(rows, 20), '你好')).toEqual({ boundary: true });
  });
});

describe('liveTextToMarkdown', () => {
  it('rebuilds tables, including wrapped cells', () => {
    const table = [
      '对比：', '', '┌──────┬──────────┐', '│ 方案 │ 说明     │', '├──────┼──────────┤', '│ A    │ 需要先备 │', '│      │ 份再执行 │',
      '├──────┼──────────┤', '│ B    │ a|b      │', '└──────┴──────────┘', '结束',
    ].join('\n');
    expect(liveTextToMarkdown(table)).toBe('对比：\n\n\n| 方案 | 说明 |\n| --- | --- |\n| A | 需要先备份再执行 |\n| B | a\\|b |\n\n结束');
  });

  it('leaves box drawings inside a code fence alone', () => {
    const fenced = '```\n┌───┬───┐\n│ a │ b │\n├───┼───┤\n│ 1 │ 2 │\n└───┴───┘\n```';
    expect(liveTextToMarkdown(fenced)).toBe(fenced);
    const nested = `\`\`\`\`markdown\n${fenced.replace('```', '```text')}\n\`\`\`\``;
    expect(liveTextToMarkdown(nested)).toBe(nested);
  });

  it('leaves prose with a lone vertical bar alone', () => {
    expect(liveTextToMarkdown('│ 引用 │')).toBe('│ 引用 │');
  });
});
