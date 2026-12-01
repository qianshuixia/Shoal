import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import type { PendingInputReason, StreamBlock } from '../../../shared/protocol.ts';
import { contextMenuPointForElement, isContextMenuKey } from '../ContextMenu.tsx';
import { splitExplicitFilePaths } from '../linkParse.ts';
import { AttachmentIcon } from './AttachmentIcon.tsx';
import { parseUserMessage, type ParsedMessageFile } from './attachments.ts';
import { fileBase } from './format.ts';
import { LocalMediaCard } from './MediaGallery.tsx';
import {
  classifyLocalMedia,
  normalizeMediaPathKey,
  resolvePathAtBlock,
  resolveStreamFilePath,
  type FileContextMenuRequest,
  type PathMutationEvent,
  type StreamMediaKind,
} from './media.ts';
import { useCopy } from './useCopy.ts';

export type UserBlock = Extract<StreamBlock, { kind: 'user' }>;

const QUEUED_REASON: Record<PendingInputReason, string> = {
  'terminal-draft': '排队中 · 等待终端草稿清空',
  working: '排队中 · 等待当前回答完成',
  blocked: '排队中 · 等待权限确认',
  'write-error': '排队中',
  interrupted: '排队中',
};

export function pendingLabel(block: UserBlock): string {
  switch (block.pending) {
    case 'queued':
      return block.pendingReason ? QUEUED_REASON[block.pendingReason] : '排队中';
    case 'sending':
      return '投递中…';
    case 'failed':
      return block.pendingReason === 'write-error' ? '写入终端失败，消息未送达' : '发送失败，消息未送达';
    case 'uncertain':
      return block.pendingReason === 'interrupted'
        ? '已粘贴但被终端按键打断，可能未提交'
        : '投递结果不确定，可能未提交';
    default:
      return '';
  }
}

export const UserBubble = memo(function UserBubble({
  block,
  blockAt,
  mediaEpoch,
  fresh,
  privacy,
  projectPath,
  pathMutations,
  onClearDeleted,
  inProject,
  onInspectFile,
  onOpenExternal,
  onFileContextMenu,
  onReuse,
  onCancelPending,
  onRetryPending,
}: {
  block: UserBlock;
  blockAt: number;
  mediaEpoch: number;
  fresh: boolean;
  privacy: boolean;
  projectPath?: string;
  pathMutations?: readonly PathMutationEvent[];
  onClearDeleted?: (key: string) => void;
  inProject?: (absPath: string) => boolean;
  onInspectFile?: (filePath: string) => void;
  onOpenExternal?: (filePath: string) => void;
  onFileContextMenu?: (req: FileContextMenuRequest) => void;
  onReuse: (text: string) => void;
  onCancelPending: (pendingId: string) => void;
  onRetryPending: (block: UserBlock) => void;
}) {
  const parsed = useMemo(() => parseUserMessage(block.text), [block.text]);
  const bodySegments = useMemo(
    () => (parsed.body ? splitExplicitFilePaths(parsed.body, projectPath) : []),
    [parsed.body, projectPath],
  );
  const [failedMediaKeys, setFailedMediaKeys] = useState<ReadonlySet<string>>(() => new Set());

  // Retry previously degraded attachments whenever the media epoch advances or message text updates.
  useEffect(() => {
    setFailedMediaKeys((prev) => (prev.size === 0 ? prev : new Set()));
  }, [mediaEpoch, block.text]);

  const handleMediaMissing = useCallback((key: string) => {
    setFailedMediaKeys((prev) => {
      if (prev.has(key)) return prev;
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  }, []);

  const { mediaFiles, nonMediaFiles } = useMemo(() => {
    const media: Array<{ path: string; key: string; kind: StreamMediaKind; label: string; original?: ParsedMessageFile }> = [];
    const plain: ParsedMessageFile[] = [];
    const seenKeys = new Set<string>();

    for (const f of parsed.files) {
      const abs = resolveStreamFilePath(f.path, projectPath) ?? f.path;
      const m = classifyLocalMedia(abs);
      if (m) {
        const key = normalizeMediaPathKey(abs);
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          media.push({ path: abs, key, kind: m.kind, label: f.name, original: f });
        }
      } else {
        plain.push(f);
      }
    }
    for (const seg of bodySegments) {
      if (seg.kind !== 'file') continue;
      const abs = resolveStreamFilePath(seg.path, projectPath);
      if (!abs) continue;
      const m = classifyLocalMedia(abs);
      if (!m) continue;
      const key = normalizeMediaPathKey(abs);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      media.push({ path: abs, key, kind: m.kind, label: fileBase(abs) || abs });
    }
    return { mediaFiles: media, nonMediaFiles: plain };
  }, [parsed.files, bodySegments, projectPath]);

  const openPathMenu = useCallback((x: number, y: number, rawPath: string) => {
    if (!onFileContextMenu) return;
    const abs = resolveStreamFilePath(rawPath, projectPath) ?? rawPath;
    const eff = resolvePathAtBlock(abs, blockAt, pathMutations).path;
    const media = classifyLocalMedia(eff);
    onFileContextMenu({ x, y, path: eff, blockAt, mediaKind: media?.kind });
  }, [onFileContextMenu, projectPath, blockAt, pathMutations]);

  const { copied, copy } = useCopy();
  const pending = block.pending;
  const isWaiting = pending === 'queued' || pending === 'sending';
  const isTroubled = pending === 'failed' || pending === 'uncertain';
  const mediaRev = block.at ?? block.id;

  const effectiveTarget = (rawPath: string): string => {
    const abs = resolveStreamFilePath(rawPath, projectPath);
    if (!abs) return rawPath;
    const mut = resolvePathAtBlock(abs, blockAt, pathMutations);
    return mut.path !== abs ? mut.path : rawPath;
  };

  // Media attachments that failed with 404 (e.g. expired Temp screenshots) gracefully degrade to standard chips.
  const activeMedia = mediaFiles.filter((m) => {
    const effKey = normalizeMediaPathKey(resolvePathAtBlock(m.path, blockAt, pathMutations).path);
    return !failedMediaKeys.has(effKey);
  });
  const degradedChips: ParsedMessageFile[] = [
    ...nonMediaFiles,
    ...mediaFiles
      .filter((m) => {
        const effKey = normalizeMediaPathKey(resolvePathAtBlock(m.path, blockAt, pathMutations).path);
        return failedMediaKeys.has(effKey) && !!m.original;
      })
      .map((m) => m.original!),
  ];

  return (
    <div
      className={`sv-user-row ${pending ? `is-${pending}` : ''} ${isWaiting ? 'is-queued' : ''} ${fresh ? 'sv-block-enter' : ''}`}
      data-testid="sv-user"
      data-pending={pending ?? ''}
    >
      <div className="sv-user-col">
        <div className="sv-user-bubble" data-private="">
          {parsed.body && (
            <span className="sv-user-text">
              {onInspectFile && bodySegments.some((s) => s.kind === 'file')
                ? bodySegments.map((seg, i) => {
                    if (seg.kind !== 'file') return seg.text;
                    const target = effectiveTarget(seg.path);
                    return (
                      <span
                        key={i}
                        role="button"
                        tabIndex={0}
                        className="sv-path-link"
                        data-testid="sv-path-link"
                        data-file-path={target}
                        title={privacy ? `在右侧面板查看 ${fileBase(target) || '文件'}` : `在右侧面板查看：${target}`}
                        onClick={() => {
                          if (window.getSelection()?.toString()) return;
                          onInspectFile(target);
                        }}
                        onContextMenu={(e) => {
                          if (!onFileContextMenu) return;
                          e.preventDefault();
                          e.stopPropagation();
                          openPathMenu(e.clientX, e.clientY, seg.path);
                        }}
                        onKeyDown={(e) => {
                          if (onFileContextMenu && isContextMenuKey(e)) {
                            e.preventDefault();
                            e.stopPropagation();
                            const pt = contextMenuPointForElement(e.currentTarget);
                            openPathMenu(pt.x, pt.y, seg.path);
                            return;
                          }
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            onInspectFile(target);
                          }
                        }}
                      >
                        {seg.text}
                      </span>
                    );
                  })
                : parsed.body}
            </span>
          )}
          {activeMedia.length > 0 && (
            <div
              className={`sv-user-media ${activeMedia.length === 1 ? 'is-single' : 'is-grid'}`}
              data-testid="sv-user-media"
            >
              {activeMedia.map((m) => (
                <LocalMediaCard
                  key={m.key}
                  path={m.path}
                  kind={m.kind}
                  label={m.label}
                  blockAt={blockAt}
                  mediaRev={mediaRev}
                  imageEpoch={mediaEpoch}
                  privacy={privacy}
                  compact
                  pathMutations={pathMutations}
                  onClearDeleted={onClearDeleted}
                  inProject={inProject}
                  onInspectFile={onInspectFile}
                  onOpenExternal={onOpenExternal}
                  onFileContextMenu={onFileContextMenu}
                  fallbackOnAnyError
                  onMissing={handleMediaMissing}
                />
              ))}
            </div>
          )}
          {degradedChips.length > 0 && (
            <div className="sv-user-files">
              {degradedChips.map((f, i) => {
                const target = effectiveTarget(f.path);
                const effName = target === f.path ? f.name : (fileBase(target) || f.name);
                const inner = (
                  <>
                    <span className="sv-msg-chip-icon"><AttachmentIcon category={f.category} /></span>
                    <span className="sv-chip-dir">{f.dirPrefix}</span>
                    <span className="sv-chip-name">{effName}</span>
                  </>
                );
                return onInspectFile ? (
                  <button
                    key={`${f.path}-${i}`}
                    type="button"
                    className={`sv-msg-chip is-${f.category}`}
                    data-testid="sv-user-file"
                    data-category={f.category}
                    data-file-path={target}
                    title={privacy ? undefined : target}
                    onClick={() => onInspectFile(target)}
                    onContextMenu={(e) => {
                      if (!onFileContextMenu) return;
                      e.preventDefault();
                      e.stopPropagation();
                      openPathMenu(e.clientX, e.clientY, f.path);
                    }}
                    onKeyDown={(e) => {
                      if (onFileContextMenu && isContextMenuKey(e)) {
                        e.preventDefault();
                        e.stopPropagation();
                        const pt = contextMenuPointForElement(e.currentTarget);
                        openPathMenu(pt.x, pt.y, f.path);
                      }
                    }}
                  >
                    {inner}
                  </button>
                ) : (
                  <span key={`${f.path}-${i}`} className={`sv-msg-chip is-${f.category}`} data-testid="sv-user-file" data-category={f.category}>
                    {inner}
                  </span>
                );
              })}
            </div>
          )}
        </div>

        {pending && (
          <div className={`sv-user-status ${isTroubled ? 'is-trouble' : ''}`} data-testid="sv-user-status" role="status">
            <span className="sv-user-status-dot" aria-hidden="true" />
            <span className="sv-user-status-text">{pendingLabel(block)}</span>
            {pending === 'queued' && block.pendingId && (
              <button type="button" className="sv-msg-btn" data-testid="sv-pending-cancel" onClick={() => onCancelPending(block.pendingId!)}>
                取消
              </button>
            )}
            {isTroubled && (
              <>
                <button type="button" className="sv-msg-btn is-primary" data-testid="sv-pending-retry" onClick={() => onRetryPending(block)}>
                  重试
                </button>
                {block.pendingId && (
                  <button type="button" className="sv-msg-btn" data-testid="sv-pending-dismiss" onClick={() => onCancelPending(block.pendingId!)}>
                    关闭提示
                  </button>
                )}
              </>
            )}
          </div>
        )}

        {!isTroubled && (
          <div className="sv-msg-actions">
            <button
              type="button"
              className={`sv-icon-btn ${copied ? 'is-ok' : ''}`}
              data-testid="sv-user-copy"
              title={copied ? '已复制' : '复制'}
              aria-label="复制消息"
              onClick={() => copy(block.text)}
            >
              {copied ? (
                <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5l3 3 6-6.5" /></svg>
              ) : (
                <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.6" /><path d="M10.5 5.5V4A1.5 1.5 0 009 2.5H4A1.5 1.5 0 002.5 4v5A1.5 1.5 0 004 10.5h1.5" /></svg>
              )}
            </button>
            <button
              type="button"
              className="sv-icon-btn"
              data-testid="sv-user-reuse"
              title="填回输入框"
              aria-label="填回输入框"
              onClick={() => onReuse(parsed.body || block.text)}
            >
              <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13 12.5H6.5a3 3 0 010-6H13M10.5 4l2.8 2.5-2.8 2.5" transform="translate(0 0)" /></svg>
            </button>
          </div>
        )}
      </div>
    </div>
  );
});
