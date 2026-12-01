import { describe, expect, it } from 'vitest';
import { Marked } from 'marked';
import { findNextExplicitFilePathStart, matchExplicitFilePathAtStart } from '../linkParse.ts';
import {
  classifyLocalMedia,
  extractMessageMedia,
  localMediaUrl,
  normalizeMediaPathKey,
  resolvePathAtBlock,
  resolveStreamFilePath,
  type PathMutationEvent,
} from './media.ts';

function lex(md: string) {
  const m = new Marked({
    gfm: true,
    extensions: [
      {
        name: 'localFilePath',
        level: 'inline',
        start(src: string) {
          return findNextExplicitFilePathStart(src);
        },
        tokenizer(src: string, tokens) {
          const prev = tokens[tokens.length - 1];
          const prevRaw = prev && 'raw' in prev ? String(prev.raw ?? '') : '';
          const prevChar = prevRaw ? prevRaw[prevRaw.length - 1] : undefined;
          const hit = matchExplicitFilePathAtStart(src, prevChar);
          if (!hit) return undefined;
          return { type: 'localFilePath', raw: hit.raw, path: hit.path };
        },
      },
    ],
  });
  return m.lexer(md);
}

describe('stream/media', () => {
  it('resolves file URIs, absolute Windows/POSIX paths, percent-encoded & relative paths while rejecting remote/traversal', () => {
    expect(resolveStreamFilePath('file:///G:/proj/out/hero.png')).toBe('G:\\proj\\out\\hero.png');
    expect(resolveStreamFilePath('G:/proj/out/hero.png:10:2')).toBe('G:\\proj\\out\\hero.png');
    expect(resolveStreamFilePath('./assets/demo.mp4', 'G:\\proj')).toBe('G:\\proj\\assets\\demo.mp4');
    expect(resolveStreamFilePath('./assets/%E7%94%9F%E6%88%90%20%E5%9B%BE.png', 'G:\\proj')).toBe('G:\\proj\\assets\\生成 图.png');
    expect(resolveStreamFilePath('assets/demo.mp4', '/Users/me/proj')).toBe('/Users/me/proj/assets/demo.mp4');
    expect(resolveStreamFilePath('../secret.png', 'G:\\proj')).toBeNull();
    expect(resolveStreamFilePath('https://example.com/a.png', 'G:\\proj')).toBeNull();
    expect(resolveStreamFilePath('\\\\server\\share\\a.png', 'G:\\proj')).toBeNull();
  });

  it('classifies only image, video, and audio (never pdf or code)', () => {
    expect(classifyLocalMedia('G:\\a\\hero.webp')?.kind).toBe('image');
    expect(classifyLocalMedia('G:\\a\\demo.mp4')?.kind).toBe('video');
    expect(classifyLocalMedia('G:\\a\\voice.wav')?.kind).toBe('audio');
    expect(classifyLocalMedia('G:\\a\\doc.pdf')).toBeNull();
    expect(classifyLocalMedia('G:\\a\\app.ts')).toBeNull();
  });

  it('extracts deduped gallery items including root codespans, spaced relative paths, plain relative paths, and excludes inline images & code blocks', () => {
    const md = [
      '已生成新图并渲染完成：',
      '![预览](G:/proj/out/inline.png)',
      '',
      '另外还导出了：',
      '- 主图：`G:\\proj\\out\\hero.png`',
      '- 根目录文件：`root-shot.png`',
      '- 带空格相对路径：`assets/生成 图.png`',
      '- 正文相对路径：已保存到 assets/plain-rel.webp 中',
      '- 重复引用（应去重）：[hero.png](file:///G:/proj/out/hero.png)',
      '- 重复引用内联图（应排除）：[inline.png](file:///G:/proj/out/inline.png)',
      '- 演示视频：[demo.mp4](./renders/demo.mp4)',
      '- 相对路径代码：`audio/bgm.mp3`',
      '- 普通代码文件：`G:\\proj\\src\\App.tsx`',
      '',
      '```bash',
      'ffmpeg -i G:\\proj\\ignored\\from-code-block.mp4 out.png',
      '```',
    ].join('\n');

    const items = extractMessageMedia(lex(md), 'G:\\proj');
    expect(items.map((x) => ({ path: x.path, kind: x.kind }))).toEqual([
      { path: 'G:\\proj\\out\\hero.png', kind: 'image' },
      { path: 'G:\\proj\\root-shot.png', kind: 'image' },
      { path: 'G:\\proj\\assets\\生成 图.png', kind: 'image' },
      { path: 'G:\\proj\\assets\\plain-rel.webp', kind: 'image' },
      { path: 'G:\\proj\\renders\\demo.mp4', kind: 'video' },
      { path: 'G:\\proj\\audio\\bgm.mp3', kind: 'audio' },
    ]);
  });

  it('keeps linked audio/video eligible for the bottom gallery when insideLink degrades inline preview to a placeholder', () => {
    const md = '[![视频](./assets/demo.mp4)](https://example.com) 以及 [下载](./assets/demo.mp4)';
    const items = extractMessageMedia(lex(md), 'G:\\proj');
    expect(items.map((x) => ({ path: x.path, kind: x.kind }))).toEqual([
      { path: 'G:\\proj\\assets\\demo.mp4', kind: 'video' },
    ]);
  });

  it('replays chronological rename/delete history so repeated operations on a reused filename never corrupt older blocks', () => {
    expect(localMediaUrl('G:\\proj\\a.png', 123)).toBe('/api/local-media?path=G%3A%5Cproj%5Ca.png&v=123');
    const mutations: PathMutationEvent[] = [
      { fromKey: normalizeMediaPathKey('G:\\proj\\a.png'), target: 'G:\\proj\\b.png', at: 1000 },
      // Later, a brand-new `a.png` was generated at t=1500 and then renamed to `c.png` at t=2000:
      { fromKey: normalizeMediaPathKey('G:\\proj\\a.png'), target: 'G:\\proj\\c.png', at: 2000 },
      // And another `a.png` at t=2500 was deleted at t=3000:
      { fromKey: normalizeMediaPathKey('G:\\proj\\a.png'), target: null, at: 3000 },
    ];
    // Old block (t=900) followed a->b at t=1000 and MUST stay on b.png even after later a->c and delete a!
    expect(resolvePathAtBlock('G:/proj/A.png', 900, mutations)).toEqual({ path: 'G:\\proj\\b.png', deleted: false });
    // Second block (t=1500) followed a->c at t=2000 and MUST stay on c.png even after delete a at t=3000!
    expect(resolvePathAtBlock('G:/proj/a.png', 1500, mutations)).toEqual({ path: 'G:\\proj\\c.png', deleted: false });
    // Third block (t=2500) sees delete a at t=3000:
    expect(resolvePathAtBlock('G:/proj/a.png', 2500, mutations)).toEqual({ path: 'G:/proj/a.png', deleted: true });
    // Fourth block (t=3500) created after deletion sees the freshly generated a.png:
    expect(resolvePathAtBlock('G:/proj/a.png', 3500, mutations)).toEqual({ path: 'G:/proj/a.png', deleted: false });
    // Cycle-free A -> B -> A replay:
    const aba: PathMutationEvent[] = [
      { fromKey: normalizeMediaPathKey('G:\\proj\\a.png'), target: 'G:\\proj\\b.png', at: 1000 },
      { fromKey: normalizeMediaPathKey('G:\\proj\\b.png'), target: 'G:\\proj\\a.png', at: 2000 },
    ];
    expect(resolvePathAtBlock('G:\\proj\\a.png', 500, aba)).toEqual({ path: 'G:\\proj\\a.png', deleted: false });
  });
});
