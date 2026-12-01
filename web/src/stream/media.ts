import type { Token, Tokens } from 'marked';
import { rawPreviewOf } from '../../../shared/protocol.ts';
import { isSingleExplicitFilePath, parseLocalFileLink, splitExplicitFilePaths } from '../linkParse.ts';
import { fileBase } from './format.ts';

export type StreamMediaKind = 'image' | 'video' | 'audio';

export interface StreamMediaItem {
  path: string; // resolved absolute local path
  key: string; // normalized dedup key
  kind: StreamMediaKind;
  label: string;
}

export interface PathMutationEvent {
  fromKey: string; // normalized key of the path being renamed or deleted
  target: string | null; // renamed absolute path, or null when deleted
  at: number; // timestamp (ms) when the mutation happened; only applies to blocks with blockAt <= at
}

export interface FileContextMenuRequest {
  x: number;
  y: number;
  path: string;
  blockAt?: number;
  mediaKind?: StreamMediaKind;
  onReload?: () => void;
  onZoom?: () => void;
}

const LINE_SUFFIX_RE = /(?:#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?|:\d+(?::\d+)?)$/i;
const REMOTE_OR_SPECIAL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
// Matches plain-text relative media paths containing at least one slash (e.g. `assets/hero.png`, `./out/demo.mp4`),
// skipping http(s)/mailto URLs and Windows drive paths (which are handled by splitExplicitFilePaths).
const REL_MEDIA_IN_TEXT_RE =
  /(?:https?:\/\/|mailto:|file:\/\/)\S+|(?<![A-Za-z0-9_./\\:-])(?:\.[\\/])?(?:[A-Za-z0-9._\u4e00-\u9fff-]+[\\/])+[A-Za-z0-9._\u4e00-\u9fff-]+\.[A-Za-z0-9]{2,5}(?![A-Za-z0-9_./\\-])/g;

function safeDecodePercent(s: string): string {
  if (!s.includes('%')) return s;
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

// Strips line/col suffixes and resolves file:// URIs, absolute Windows/POSIX paths, or project-relative paths.
export function resolveStreamFilePath(raw: string, projectPath?: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('\\\\') || trimmed.startsWith('#')) return null;

  if (/^file:/i.test(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith('/')) {
    const parsed = parseLocalFileLink(trimmed);
    return parsed?.localPath ?? null;
  }

  // Reject http:, https:, data:, mailto:, javascript:, etc.
  if (REMOTE_OR_SPECIAL_SCHEME_RE.test(trimmed)) return null;
  if (!projectPath) return null;

  const noHash = trimmed.split('#')[0] ?? '';
  const noQuery = safeDecodePercent((noHash.split('?')[0] ?? '').replace(LINE_SUFFIX_RE, '').trim());
  if (!noQuery || noQuery.startsWith('//') || noQuery.startsWith('\\\\')) return null;
  if (/[\r\n\u0000-\u001f<>|*?"]/.test(noQuery)) return null;

  const relSegs = noQuery.replaceAll('\\', '/').split('/').filter((s) => s && s !== '.');
  if (relSegs.length === 0 || relSegs.includes('..')) return null;

  const posix = projectPath.startsWith('/');
  const base = posix
    ? projectPath.replace(/\/+$/, '')
    : projectPath.replace(/\//g, '\\').replace(/\\+$/, '');
  const sep = posix ? '/' : '\\';
  return `${base}${sep}${relSegs.join(sep)}`;
}

// Canonical key for deduplicating identical local file paths across links, inline images, and bare paths.
export function normalizeMediaPathKey(filePath: string): string {
  const parsed = parseLocalFileLink(filePath);
  const clean = (parsed?.localPath ?? filePath.replace(LINE_SUFFIX_RE, '')).replaceAll('\\', '/').replace(/\/+$/, '');
  return /^[A-Za-z]:\//.test(clean) ? clean.toLowerCase() : clean;
}

export function classifyLocalMedia(filePath: string): { kind: StreamMediaKind; mime: string } | null {
  const parsed = parseLocalFileLink(filePath);
  const clean = parsed?.localPath ?? filePath.replace(LINE_SUFFIX_RE, '').split('?')[0] ?? '';
  if (!clean) return null;
  const preview = rawPreviewOf(clean);
  if (!preview || preview.kind === 'pdf') return null;
  return { kind: preview.kind, mime: preview.mime };
}

export function localMediaUrl(absPath: string, rev?: string | number): string {
  const base = `/api/local-media?path=${encodeURIComponent(absPath)}`;
  if (rev === undefined || rev === '') return base;
  return `${base}&v=${encodeURIComponent(String(rev))}`;
}

// Replays chronological rename/delete events that occurred at or after `blockAt` (`ev.at >= blockAt`),
// so renaming/deleting a newly created file at the same path NEVER rewrites older blocks that already point elsewhere.
export function resolvePathAtBlock(
  absPath: string,
  blockAt: number | undefined,
  mutations?: readonly PathMutationEvent[],
): { path: string; deleted: boolean } {
  if (!mutations || mutations.length === 0 || blockAt === undefined) {
    return { path: absPath, deleted: false };
  }
  let current = absPath;
  let deleted = false;
  for (const ev of mutations) {
    if (ev.at < blockAt) continue;
    if (normalizeMediaPathKey(current) !== ev.fromKey) continue;
    if (ev.target === null) {
      deleted = true;
    } else {
      current = ev.target;
      deleted = false;
    }
  }
  return { path: current, deleted };
}

function isRelativeMediaCodespan(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 300) return false;
  if (/[\t\r\n\u0000-\u001f"'`<>|*?·—‘’“”…\u3000-\u303f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65]/.test(trimmed)) {
    return false;
  }
  if (trimmed.startsWith('//') || trimmed.startsWith('\\\\') || REMOTE_OR_SPECIAL_SCHEME_RE.test(trimmed)) return false;
  if (trimmed.startsWith('.') && !trimmed.startsWith('./') && !trimmed.startsWith('.\\')) return false;
  return classifyLocalMedia(trimmed) !== null;
}

// Walks a Marked token tree (skipping fenced code blocks and raw HTML) and collects unique local media references
// that are NOT already rendered inline as Markdown images (`![alt](localPath)`).
export function extractMessageMedia(tokens: Token[], projectPath?: string): StreamMediaItem[] {
  const inlineKeys = new Set<string>();
  const seen = new Set<string>();
  const candidates: StreamMediaItem[] = [];

  const pushCandidate = (rawPath: string) => {
    const abs = resolveStreamFilePath(rawPath, projectPath);
    if (!abs) return;
    const media = classifyLocalMedia(abs);
    if (!media) return;
    const key = normalizeMediaPathKey(abs);
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({
      path: abs,
      key,
      kind: media.kind,
      label: fileBase(abs) || abs,
    });
  };

  const scanPlainText = (text: string) => {
    for (const seg of splitExplicitFilePaths(text, projectPath)) {
      if (seg.kind === 'file') pushCandidate(seg.path);
    }
    if (!projectPath) return;
    REL_MEDIA_IN_TEXT_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = REL_MEDIA_IN_TEXT_RE.exec(text)) !== null) {
      const tok = m[0];
      if (/^(?:https?:\/\/|mailto:|file:\/\/)/i.test(tok)) continue;
      if (classifyLocalMedia(tok)) pushCandidate(tok);
    }
  };

  const walk = (list: Token[] | undefined, insideLink = false): void => {
    if (!list || list.length === 0) return;
    for (const tok of list) {
      switch (tok.type) {
        case 'code':
        case 'html':
        case 'space':
        case 'hr':
        case 'br':
        case 'mathBlock':
        case 'mathInline':
          break;
        case 'image': {
          const href = ((tok as Tokens.Image).href ?? '').trim();
          const abs = resolveStreamFilePath(href, projectPath);
          const media = abs ? classifyLocalMedia(abs) : null;
          if (abs && media) {
            // Inside a Markdown link, StreamMarkdown only renders images inline; video/audio degrade to text placeholders,
            // so keep linked video/audio eligible for the message-bottom gallery instead of suppressing them.
            if (!insideLink || media.kind === 'image') {
              inlineKeys.add(normalizeMediaPathKey(abs));
            }
          }
          break;
        }
        case 'link': {
          const l = tok as Tokens.Link;
          const href = (l.href ?? '').trim();
          if (href) pushCandidate(href);
          walk(l.tokens, true);
          break;
        }
        case 'localFilePath': {
          const fp = (tok as unknown as { path?: string }).path;
          if (fp) pushCandidate(fp);
          break;
        }
        case 'codespan': {
          const text = (tok as Tokens.Codespan).text;
          const explicit = isSingleExplicitFilePath(text, projectPath);
          if (explicit) {
            pushCandidate(explicit);
          } else if (projectPath && isRelativeMediaCodespan(text)) {
            pushCandidate(text);
          }
          break;
        }
        case 'text': {
          const t = tok as Tokens.Text;
          if (t.tokens && t.tokens.length > 0) {
            walk(t.tokens, insideLink);
          } else if (t.text) {
            scanPlainText(t.text);
          }
          break;
        }
        case 'paragraph':
        case 'heading':
        case 'strong':
        case 'em':
        case 'del':
        case 'blockquote': {
          walk((tok as { tokens?: Token[] }).tokens, insideLink);
          break;
        }
        case 'list': {
          for (const item of (tok as Tokens.List).items) {
            walk(item.tokens, insideLink);
          }
          break;
        }
        case 'table': {
          const tb = tok as Tokens.Table;
          for (const cell of tb.header) walk(cell.tokens, insideLink);
          for (const row of tb.rows) {
            for (const cell of row) walk(cell.tokens, insideLink);
          }
          break;
        }
        default: {
          if ('tokens' in tok && Array.isArray((tok as { tokens?: Token[] }).tokens)) {
            walk((tok as { tokens?: Token[] }).tokens, insideLink);
          }
          break;
        }
      }
    }
  };

  walk(tokens);
  if (inlineKeys.size === 0) return candidates;
  return candidates.filter((item) => !inlineKeys.has(item.key));
}

// Copies a loaded image as PNG bitmap into the browser clipboard.
// Calls navigator.clipboard.write synchronously with a Blob Promise so WebKit/WKWebView preserves user activation.
export async function copyImageBitmapToClipboard(src: string): Promise<void> {
  if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) {
    throw new Error('当前环境不支持直接复制图片内容，请改用「复制文件」');
  }
  const pngBlobPromise = (async (): Promise<Blob> => {
    const img = new Image();
    img.decoding = 'async';
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('无法加载图片内容'));
      img.src = src;
    });
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (!w || !h) throw new Error('图片尺寸无效');
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('无法创建画布');
    ctx.drawImage(img, 0, 0);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('图片编码失败');
    return blob;
  })();

  await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlobPromise })]);
}
