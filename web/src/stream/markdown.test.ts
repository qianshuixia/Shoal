import { describe, expect, it } from 'vitest';
import type { Token } from 'marked';
import { joinCjkSoftBreaks, openFenceCloser, stabilizePartialMarkdown, streamMarked } from './markdown.ts';

type Node = Token & { tokens?: Token[]; text?: string };
const shape = (tokens: Token[] | undefined): string =>
  (tokens ?? []).map((t) => {
    const n = t as Node;
    if (n.type === 'paragraph' || (n.type === 'text' && n.tokens)) return shape(n.tokens);
    if (n.type === 'text' || n.type === 'escape') return n.text ?? '';
    if (n.type === 'space') return '';
    return `<${n.type}:${n.tokens?.length ? shape(n.tokens) : n.text ?? n.raw}>`;
  }).join('');
const md = (s: string) => shape(streamMarked.lexer(s));

describe('stream Markdown grammar', () => {
  it('renders bold next to Chinese punctuation without flipping later pairs', () => {
    expect(md('**注意：**请先备份，这是**“重点”**内容，用**`npm test`**验证')).toBe(
      '<strong:注意：>请先备份，这是<strong:“重点”>内容，用<strong:<codespan:npm test>>验证',
    );
    expect(md('这是**方案 A（推荐）**继续文字，以及**「重要」**说明')).toBe('这是<strong:方案 A（推荐）>继续文字，以及<strong:「重要」>说明');
  });

  it('leaves native emphasis and code alone', () => {
    expect(md('**A**、**B** and *c*')).toBe('<strong:A>、<strong:B> and <em:c>');
    expect(md('`**注意：**请`')).toBe('<codespan:**注意：**请>');
  });

  it('strikes out only double tildes', () => {
    expect(md('耗时约 10~20ms，峰值 30~40ms')).toBe('耗时约 10~20ms，峰值 30~40ms');
    expect(md('~~旧方案~~ 新方案')).toBe('<del:旧方案> 新方案');
  });

  it('does not mistake prices, shell variables or regexes for formulas', () => {
    for (const s of ['echo $HOME/$USER and $PATH:$SHELL', '正则 /^foo$/ 和 /^bar$/', '在中文里$HOME和$PATH都很常用', '路径 ${FOO}/${BAR}', '$5 到 $10']) {
      expect(md(s)).toBe(s);
    }
    expect(md('费用$5，公式$x+1$')).toBe('费用$5，公式<mathInline:x+1>');
    expect(md('公式 \\(a^2+b^2\\) 与 $E=mc^2$。')).toBe('公式 <mathInline:a^2+b^2> 与 <mathInline:E=mc^2>。');
    expect(md('\\[\nx=1\n\\]')).toBe('<mathBlock:x=1>');
    expect(md('\\[待定\\]')).toBe('[待定]');
  });

  it('ends bare URLs at Chinese punctuation', () => {
    expect(md('见 https://example.com/a，然后继续')).toBe('见 <link:https://example.com/a>，然后继续');
    expect(md('见 https://example.com/a?b=1 继续')).toBe('见 <link:https://example.com/a?b=1> 继续');
  });

  it('keeps footnote text visible', () => {
    const tokens = streamMarked.lexer('说明[^1]。\n\n[^1]: 必须先备份\n[^2]: 第二条');
    expect(tokens.filter((t) => t.type === 'footnoteDef').map((t) => t.raw.trim())).toEqual(['[^1]: 必须先备份', '[^2]: 第二条']);
    expect(md('说明[^1]。')).toBe('说明<footnoteRef:[^1]>。');
  });

  it('accepts indented footnotes and ends them at the next block', () => {
    const tokens = streamMarked.lexer('说明[^1]。\n\n [^1]: 必须先备份\n   第二行\n# 下一节');
    expect(tokens.map((t) => t.type).filter((t) => t !== 'space')).toEqual(['paragraph', 'footnoteDef', 'heading']);
    expect(shape((tokens.find((t) => t.type === 'footnoteDef') as unknown as { tokens: Token[] }).tokens)).toContain('第二行');
  });

  it('ends a footnote at an indented heading', () => {
    expect(streamMarked.lexer('说明[^1]\n\n[^1]: 第一段\n  ## 下一节').map((t) => t.type).filter((t) => t !== 'space')).toEqual(['paragraph', 'footnoteDef', 'heading']);
  });

  it('keeps balanced brackets in URLs', () => {
    expect(md('见 https://example.test/a_(b)，再试')).toBe('见 <link:https://example.test/a_(b)>，再试');
    expect(md('（见 https://example.test/a)，再试')).toBe('（见 <link:https://example.test/a>)，再试');
  });

  it('finds a formula block after unclosed or escaped markers', () => {
    const types = (text: string) => streamMarked.lexer(text).map((t) => t.type).filter((t) => t !== 'space');
    expect(types('说明\n\\[普通括号\n\\[ a = b^2 \\]\n后文')).toEqual(['paragraph', 'mathBlock', 'paragraph']);
    expect(types('说明\n  $$\nE = mc^2\n$$\n后文')).toEqual(['paragraph', 'mathBlock', 'paragraph']);
    expect(types('价格 $$ 未闭合\n\\[x\n\\[y')).toEqual(['paragraph']);
  });

  it('closes bold text that ends in an ASCII symbol before Chinese', () => {
    const strong = (streamMarked.lexer('使用**C++**语言、**A/B**测试、**{id}**字段、**a=b**条件、**$100**预算')[0] as { tokens: Token[] }).tokens
      .filter((t) => t.type === 'strong').map((t) => t.raw);
    expect(strong).toEqual(['**C++**', '**A/B**', '**{id}**', '**a=b**', '**$100**']);
  });

  it('does not treat a sed group as a formula', () => {
    expect((streamMarked.lexer('sed 用 s/\\(foo\\)/x/')[0] as { tokens: Token[] }).tokens.some((t) => t.type === 'mathInline')).toBe(false);
    expect((streamMarked.lexer('令 \\(x\\) 为')[0] as { tokens: Token[] }).tokens.some((t) => t.type === 'mathInline')).toBe(true);
  });

  it('stays fast on many unclosed markers', () => {
    for (const unit of ['\\[x\n', '$$x\n', '**x：', '~~x ', '\\(x ', '$x ', '[^1] ']) {
      const started = performance.now();
      streamMarked.lexer(unit.repeat(Math.ceil(24_000 / unit.length)));
      expect(performance.now() - started, unit).toBeLessThan(800);
    }
  });

  it('joins soft line breaks between Chinese characters only', () => {
    expect(joinCjkSoftBreaks('这是一\n段话 with\nEnglish')).toBe('这是一段话 with\nEnglish');
  });
});

describe('partial Markdown', () => {
  it('closes the fence that is actually open', () => {
    expect(openFenceCloser('- item\n  ```mermaid\n  graph TD')).toBe('\n  ```');
    expect(openFenceCloser('1. ```ts\n   a')).toBe('\n   ```');
    expect(openFenceCloser('~~~mermaid\ngraph TD')).toBe('\n~~~');
    expect(openFenceCloser('````md\n```js\nx\n```\n````')).toBeNull();
    expect(openFenceCloser('```js\nx\n```\n后文')).toBeNull();
    expect(openFenceCloser('> ```echarts\n> {')).toBe('\n> ```');
    expect(openFenceCloser('> ```echarts\n> {\n```js\nx')).toBe('\n```');
  });

  it('reports whether the tail block is still being written', () => {
    expect(stabilizePartialMarkdown('```echarts\n{').tailOpen).toBe(true);
    expect(stabilizePartialMarkdown('$$\n\\frac{a+b').tailOpen).toBe(true);
    expect(stabilizePartialMarkdown('$$\nx\n$$\n后文').tailOpen).toBe(false);
    expect(stabilizePartialMarkdown('这是 **半截')).toEqual({ text: '这是 **半截**', tailOpen: false });
  });
});
