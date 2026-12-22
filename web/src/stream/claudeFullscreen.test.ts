import xtermHeadless from '@xterm/headless';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { extractPtyLiveFromLines, readTermBufferSnapshot, type PtyLiveExtract } from '../../../shared/ptyLive.ts';
import { createLiveStitcher } from './liveText.ts';

const COLS = 80;
const ROWS = 24;
const dim = (text: string) => `\x1b[2m${text}\x1b[22m`;
const STATUS = ['', '✻ Noodling… (12s · ↓ 1.2k tokens)', dim('  ⎿  Tip: Use /btw to ask a side question')];
const COMPOSER = ['', dim('─'.repeat(COLS)), dim('❯'), dim('─'.repeat(COLS)), '  ctx ━━━━ 15%', '  ⏵⏵ bypass permissions on · esc to interrupt'];

describe('Claude fullscreen live text', () => {
  let term: InstanceType<typeof xtermHeadless.Terminal>;
  beforeEach(() => {
    term = new xtermHeadless.Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true });
    term.write('\x1b[?1049h');
  });
  afterEach(() => term.dispose());

  /** Repaints the whole screen like the fullscreen TUI: the conversation tail sits above a pinned composer. */
  const paint = async (conversation: string[], status = STATUS): Promise<PtyLiveExtract> => {
    const height = ROWS - COMPOSER.length;
    const tail = [...conversation, ...status].slice(-height);
    const rows = [...tail, ...Array<string>(height - tail.length).fill(''), ...COMPOSER];
    await new Promise<void>((done) => term.write(rows.map((row, i) => `\x1b[${i + 1};1H\x1b[2K${row}`).join(''), done));
    const snap = readTermBufferSnapshot(term.buffer.active, term.rows);
    expect(snap.isAlternate).toBe(true);
    return extractPtyLiveFromLines('claude', snap.lines, '你好', snap.isAlternate);
  };
  const user = '\x1b[48;5;237m❯ 你好\x1b[K\x1b[49m';

  it('keeps a reply that is taller than the screen complete', async () => {
    const stitcher = createLiveStitcher();
    const reply = Array.from({ length: 60 }, (_, i) => `第 ${i} 行正文内容文字`);
    let text = '';
    for (let n = 1; n <= reply.length; n++) {
      const shown = reply.slice(0, n).map((row, i) => (i === 0 ? `● ${row}` : `  ${row}`));
      text = stitcher.push(await paint([user, '', ...shown])).answerText ?? '';
      expect(text).toBe(reply.slice(0, n).join('\n'));
    }
    expect(text).not.toContain('Tip');
  });

  it('ends the reply at every form of tool call', async () => {
    const reply = [user, '', '● 先看代码。', ''];
    for (const tool of [
      ['  Running 1 shell command…'],
      [dim('● Running cd /tmp; ls…'), dim('     head -20')],
      ['  更新记忆并确认状态 · 13s', dim('  ⎿  $ git status')],
      [dim('  Ran 2 shell commands')],
      [dim('  ⎿  $ npm test')],
    ]) {
      const ext = await paint([...reply, ...tool]);
      expect(ext, tool[0]).toMatchObject({ boundary: true });
      expect(ext.answerText, tool[0]).toBeUndefined();
    }
  });

  it('keeps tool glyphs quoted in a reply', async () => {
    const ext = await paint([user, '', '● 界面长这样：', '    ⎿  示例输出', '  以上是示例。']);
    expect(ext.answerText).toContain('⎿  示例输出');
    expect(ext.answerText).toContain('以上是示例。');
  });

  it('leaves out rows that Claude Code prints after the reply', async () => {
    const ext = await paint([user, '', '● 已经完成。', '', dim('✻ Brewed for 7m 3s'), '', dim('※ recap: 上一轮做了什么')]);
    expect(ext.answerText).toBe('已经完成。');
  });

  it('shows progress notes as thinking and ignores background notices', async () => {
    const note = await paint([user, '', '● 核对已通过，接下来检查时序。', dim('  · summary')]);
    expect(note).toMatchObject({ boundary: true, thinkingText: '核对已通过，接下来检查时序。' });
    expect(note.answerText).toBeUndefined();
    expect((await paint([user, '', '● Background command "跑测试" completed (exit code 0)'])).answerText).toBeUndefined();
  });

  it('reads nothing while the view is scrolled up or garbled', async () => {
    expect(await paint(['● 很早以前的一段回答', '  第二行'], [])).toEqual({});
    expect(await paint(['● 错位的画面', '', '           ✻ Noodling… (12s · ↓ 1k tokens)'])).toEqual({});
  });

  it('freezes instead of gluing older text onto the reply', async () => {
    const stitcher = createLiveStitcher();
    const reply = Array.from({ length: 10 }, (_, i) => `  当前回答第 ${i} 行的内容`);
    const before = stitcher.push(await paint([user, '', '● 当前回答的开头文字', ...reply])).answerText;
    const old = Array.from({ length: 20 }, (_, i) => `  完全无关的旧内容第 ${i} 行`);
    for (let i = 0; i < 20; i++) expect(stitcher.push(await paint(old)).answerText).toBe(before);
  });
});
