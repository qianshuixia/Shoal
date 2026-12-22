import { Marked, type Token, type Tokens } from 'marked';
import remend from 'remend';
import { findNextExplicitFilePathStart, matchExplicitFilePathAtStart } from '../linkParse.ts';

export interface MathBlockToken {
  type: 'mathBlock';
  raw: string;
  text: string;
}

export interface MathInlineToken {
  type: 'mathInline';
  raw: string;
  text: string;
}

export interface LocalFilePathToken {
  type: 'localFilePath';
  raw: string;
  path: string;
}

export interface FootnoteDefToken {
  type: 'footnoteDef';
  raw: string;
  label: string;
  tokens: Token[];
}

export interface FootnoteRefToken {
  type: 'footnoteRef';
  raw: string;
  label: string;
}

const CJK = '\\u3040-\\u30ff\\u3400-\\u9fff\\uf900-\\ufaff';
const CJK_PUNCT = '\\u3000-\\u303f\\uff00-\\uffef“”‘’…—';
const CJK_CHAR_RE = new RegExp(`[${CJK}]`);
const CJK_ANY_RE = new RegExp(`[${CJK}${CJK_PUNCT}]`);
const CJK_SOFT_BREAK_RE = new RegExp(`(?<=[${CJK}${CJK_PUNCT}])[ \\t]*\\n[ \\t]*(?=[${CJK}${CJK_PUNCT}])`, 'g');
const EDGE_PUNCT_RE = /[\p{P}\p{S}]/u;
const STRONG_RE = /^\*\*(?![\s*])((?:`[^`\n]*`|\\.|[^*\\`\n]|\*(?!\*))+?)(?<![\s*])\*\*(?!\*)/;
const URL_BEFORE_CJK_PUNCT_RE = new RegExp(`^https?://[^\\s<${CJK_PUNCT}]+(?=[${CJK_PUNCT}])`, 'i');

const FOOTNOTE_DEF_RE = /^\[\^[^\]\s]+\]:/;
const MAX_TEX_BLOCK_CHARS = 8_000;

/**
 * Index of the first later line that starts with `marker` (up to three spaces of indent) and passes `accept`.
 * marked cuts the paragraph at every index `start` reports and rescans all remaining text, so only positions that
 * really become a block may be reported; otherwise many unclosed markers take quadratic time.
 */
function lineStartIndexOf(src: string, marker: string, accept: (at: number) => boolean): number | undefined {
  for (let i = src.indexOf(marker); i >= 0; i = src.indexOf(marker, i + marker.length)) {
    let at = i;
    while (at > 0 && i - at < 3 && src[at - 1] === ' ') at--;
    if (at > 0 && src[at - 1] === '\n' && accept(i)) return at;
  }
  return undefined;
}

/** Matches a `$$…$$` or `\[…\]` block whose opening marker is at `at`. */
function matchMathBlock(src: string, at: number): { text: string; end: number } | undefined {
  const tex = src.startsWith('\\[', at);
  if (!tex && !src.startsWith('$$', at)) return undefined;
  const close = src.indexOf(tex ? '\\]' : '$$', at + 2);
  if (close < 0 || (tex && close - at > MAX_TEX_BLOCK_CHARS)) return undefined;
  const end = close + 2;
  if (!/^[ \t]*(?:\n|$)/.test(src.slice(end, end + 200))) return undefined;
  const text = src.slice(at + 2, close).trim();
  if (!text) return undefined;
  // `\[` is also how plain brackets are escaped, so require something that looks like a formula.
  if (tex && (/\n[ \t]*\n/.test(text) || !/[=\\^_+<>]/.test(text) || CJK_ANY_RE.test(text))) return undefined;
  return { text, end };
}

const minIndex = (a: number | undefined, b: number | undefined): number | undefined =>
  a === undefined ? b : b === undefined ? a : Math.min(a, b);

function lastChar(tokens: Token[]): string {
  const prev = tokens[tokens.length - 1];
  return prev && 'raw' in prev ? String(prev.raw ?? '').slice(-1) : '';
}

// Same rule as GFM autolinks: trailing punctuation is not part of the URL, a closing bracket only if unbalanced.
function trimUrlTail(url: string): string {
  let out = url;
  for (;;) {
    const last = out[out.length - 1];
    const opener = last === ')' ? '(' : last === ']' ? '[' : '';
    const drop = opener ? out.split(last).length > out.split(opener).length : /[.,:;!?'"*_~]/.test(last);
    if (!drop) return out;
    out = out.slice(0, -1);
  }
}

/** A browser renders a soft line break as a space, which leaves a visible gap between two Chinese characters. */
export function joinCjkSoftBreaks(text: string): string {
  return text.includes('\n') ? text.replace(CJK_SOFT_BREAK_RE, '') : text;
}

export const streamMarked = new Marked({
  gfm: true,
  tokenizer: {
    // GFM also accepts a single `~`, which strikes out ranges such as `10~20ms，峰值 30~40ms`.
    del(src: string): Tokens.Del | undefined {
      const m = /^~~(?![\s~])([\s\S]*?[^\s~])~~(?!~)/.exec(src);
      if (!m) return undefined;
      return { type: 'del', raw: m[0], text: m[1], tokens: this.lexer.inlineTokens(m[1]) };
    },
    // Bare URLs otherwise swallow the Chinese punctuation and text that follow them.
    url(src: string): Tokens.Link | false {
      const m = URL_BEFORE_CJK_PUNCT_RE.exec(src);
      if (!m) return false;
      const raw = trimUrlTail(m[0]);
      return { type: 'link', raw, text: raw, href: raw, tokens: [{ type: 'text', raw, text: raw }] };
    },
  },
  extensions: [
    {
      name: 'mathBlock',
      level: 'block',
      start(src: string) {
        const accept = (at: number) => matchMathBlock(src, at) !== undefined;
        return minIndex(
          lineStartIndexOf(src, '$$', accept),
          src.includes('\\]') ? lineStartIndexOf(src, '\\[', accept) : undefined,
        );
      },
      tokenizer(src: string): MathBlockToken | undefined {
        const hit = matchMathBlock(src, /^ {0,3}/.exec(src)![0].length);
        return hit && { type: 'mathBlock', raw: src.slice(0, hit.end), text: hit.text };
      },
    },
    {
      // Declared as its own block so CommonMark does not consume `[^1]: text` as an invisible link definition.
      name: 'footnoteDef',
      level: 'block',
      start(src: string) {
        return lineStartIndexOf(src, '[^', (at) => FOOTNOTE_DEF_RE.test(src.slice(at, at + 200)));
      },
      tokenizer(src: string): FootnoteDefToken | undefined {
        const m = /^ {0,3}\[\^([^\]\s]+)\]:[ \t]*([^\n]*(?:\n(?:\t| {2,})(?! *(?:\[\^|#{1,6}\s|`{3}|~{3}))\S[^\n]*)*)/.exec(src);
        if (!m) return undefined;
        return { type: 'footnoteDef', raw: m[0], label: m[1], tokens: this.lexer.inlineTokens(m[2].trim()) };
      },
    },
    {
      name: 'footnoteRef',
      level: 'inline',
      start(src: string) {
        const i = src.indexOf('[^');
        return i < 0 ? undefined : i;
      },
      tokenizer(src: string): FootnoteRefToken | undefined {
        const m = /^\[\^(\d{1,3})\](?!\()/.exec(src);
        return m ? { type: 'footnoteRef', raw: m[0], label: m[1] } : undefined;
      },
    },
    {
      name: 'mathInline',
      level: 'inline',
      start(src: string) {
        const dollar = src.indexOf('$');
        const tex = src.indexOf('\\(');
        return minIndex(dollar < 0 ? undefined : dollar, tex < 0 ? undefined : tex);
      },
      tokenizer(src: string, tokens: Token[]): MathInlineToken | undefined {
        const tex = /^\\\(([^\n]+?)\\\)/.exec(src) ?? /^\$\$([^$\n]+?)\$\$/.exec(src);
        // Plain words are a regex group (`\(foo\)`), not a formula.
        if (tex) return CJK_ANY_RE.test(tex[1]) || /^\s*[A-Za-z]{3,}(?:\s+[A-Za-z]+)*\s*$/.test(tex[1]) ? undefined : { type: 'mathInline', raw: tex[0], text: tex[1].trim() };
        // Prices (`$5`), shell variables (`$HOME/$USER`, `${A}/${B}`) and regexes (`/^a$/`) all contain paired dollars.
        if (/[\w$/}\])]/.test(lastChar(tokens))) return undefined;
        const m = /^\$(?![\s$/])((?:\\\$|[^$\n])+?)(?<!\s)\$(?![\w{(/$])/.exec(src);
        if (!m) return undefined;
        const expr = m[1];
        if (/^[\d.,\s]+$/.test(expr)) return undefined;
        if (CJK_ANY_RE.test(expr) && !/\\text|\\mathrm/.test(expr)) return undefined;
        return { type: 'mathInline', raw: m[0], text: expr };
      },
    },
    {
      // CommonMark refuses to open or close `**` between punctuation and a letter. Chinese has no spaces there, so
      // `**注意：**请` stays literal and flips every later pair. Handle only those cases; the rest stay native.
      name: 'cjkStrong',
      level: 'inline',
      start(src: string) {
        const i = src.indexOf('**');
        return i < 0 ? undefined : i;
      },
      tokenizer(src: string, tokens: Token[]): Tokens.Strong | undefined {
        const m = STRONG_RE.exec(src);
        if (!m) return undefined;
        const text = m[1];
        const before = lastChar(tokens);
        const after = src[m[0].length] ?? '';
        const first = text[0];
        const last = text[text.length - 1];
        const letter = /[\p{L}\p{N}]/u;
        const blockedClose = letter.test(after) && EDGE_PUNCT_RE.test(last) && (CJK_CHAR_RE.test(after) || CJK_ANY_RE.test(last));
        const blockedOpen = letter.test(before) && EDGE_PUNCT_RE.test(first) && (CJK_CHAR_RE.test(before) || CJK_ANY_RE.test(first));
        if (!blockedClose && !blockedOpen) return undefined;
        return { type: 'strong', raw: m[0], text, tokens: this.lexer.inlineTokens(text) };
      },
    },
    {
      // Runs before CommonMark's `escape` and `em` rules so Windows paths like `G:\proj\.studio\a_b_c.jpg`
      // never lose their `\.` backslash or get split into italics.
      name: 'localFilePath',
      level: 'inline',
      start(src: string) {
        return findNextExplicitFilePathStart(src);
      },
      tokenizer(src: string, tokens: Token[]): LocalFilePathToken | undefined {
        const hit = matchExplicitFilePathAtStart(src, lastChar(tokens) || undefined);
        if (!hit) return undefined;
        return { type: 'localFilePath', raw: hit.raw, path: hit.path };
      },
    },
  ],
});

/** Returns the text that closes a still-open code fence (`~~~`, long and list-nested fences included), or null. */
export function openFenceCloser(content: string): string | null {
  let open: { char: string; len: number; prefix: string; quotes: number } | null = null;
  for (const line of content.split('\n')) {
    const quotes = /^[\s>]*/.exec(line)![0].split('>').length - 1;
    // Leaving the quote ends a fence that was opened inside it.
    if (open && quotes < open.quotes) open = null;
    if (open) {
      const close = /^[\s>]*(`{3,}|~{3,})\s*$/.exec(line);
      if (close && quotes === open.quotes && close[1][0] === open.char && close[1].length >= open.len) open = null;
      continue;
    }
    const m = /^([\s>]*(?:(?:[-*+]|\d{1,9}[.)])\s+)*)(`{3,}|~{3,})(.*)$/.exec(line);
    if (!m || (m[2][0] === '`' && m[3].includes('`'))) continue;
    open = { char: m[2][0], len: m[2].length, prefix: m[1].replace(/[^\s>]/g, ' '), quotes: m[1].split('>').length - 1 };
  }
  return open ? `\n${open.prefix}${open.char.repeat(open.len)}` : null;
}

export interface PartialMarkdown {
  text: string;
  /** The last block is a code fence or display formula that is still being written. */
  tailOpen: boolean;
}

// Self-heals incomplete streaming Markdown (unclosed fences, bold/italic, links, math blocks).
export function stabilizePartialMarkdown(slice: string): PartialMarkdown {
  const closer = openFenceCloser(slice);
  // Everything after an open fence is code, so inline healing would only corrupt it.
  if (closer !== null) return { text: slice + closer, tailOpen: true };
  const outsideCode = slice.replace(/^[\s>]*(`{3,}|~{3,})[\s\S]*?^[\s>]*\1[ \t]*$/gm, '').replace(/`[^`\n]*`/g, '');
  const mathOpen = (outsideCode.match(/\$\$/g)?.length ?? 0) % 2 === 1;
  return { text: remend(slice, { linkMode: 'text-only', singleTilde: false }), tailOpen: mathOpen };
}
