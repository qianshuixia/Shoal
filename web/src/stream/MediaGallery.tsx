import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { ImageLightbox } from '../ImageViewer.tsx';
import { contextMenuPointForElement, isContextMenuKey } from '../ContextMenu.tsx';
import { AttachmentIcon } from './AttachmentIcon.tsx';
import { fileBase } from './format.ts';
import {
  localMediaUrl,
  normalizeMediaPathKey,
  resolvePathAtBlock,
  type FileContextMenuRequest,
  type PathMutationEvent,
  type StreamMediaItem,
  type StreamMediaKind,
} from './media.ts';

const GALLERY_PAGE_SIZE = 6;

function mediaKindLabel(kind: StreamMediaKind): string {
  if (kind === 'video') return '视频';
  if (kind === 'audio') return '音频';
  return '图片';
}

export interface LocalMediaCardProps {
  path: string;
  kind: StreamMediaKind;
  label?: string;
  blockAt?: number;
  mediaRev?: string | number;
  imageEpoch?: number;
  privacy: boolean;
  compact?: boolean;
  inline?: boolean;
  pathMutations?: readonly PathMutationEvent[];
  onClearDeleted?: (key: string) => void;
  inProject?: (absPath: string) => boolean;
  onInspectFile?: (filePath: string) => void;
  onOpenExternal?: (filePath: string) => void;
  onFileContextMenu?: (req: FileContextMenuRequest) => void;
  // When true, a confirmed 404 calls `onMissing` to hide auto-extracted gallery entries,
  // while non-404 errors (e.g. 403 busy / 413 too large) stay visible with a Retry action.
  hideOnMissing?: boolean;
  // When true (used by UserBubble), ANY load/decode error immediately calls `onMissing` so the card degrades to its original chip.
  fallbackOnAnyError?: boolean;
  onMissing?: (key: string) => void;
}

export const LocalMediaCard = memo(function LocalMediaCard({
  path,
  kind,
  label,
  blockAt,
  mediaRev,
  imageEpoch = 0,
  privacy,
  compact = false,
  inline = false,
  pathMutations,
  onClearDeleted,
  inProject,
  onInspectFile,
  onOpenExternal,
  onFileContextMenu,
  hideOnMissing = false,
  fallbackOnAnyError = false,
  onMissing,
}: LocalMediaCardProps) {
  const resolved = resolvePathAtBlock(path, blockAt, pathMutations);
  const effectivePath = resolved.path;
  const deleted = resolved.deleted;
  const pathKey = normalizeMediaPathKey(effectivePath);
  const safeBase = fileBase(effectivePath) || effectivePath;
  // In privacy mode, never surface raw Markdown alt text (which could contain a full local path).
  const displayName = privacy
    ? safeBase
    : (label && effectivePath === path ? label : safeBase);

  const [localRev, setLocalRev] = useState(0);
  const [failed, setFailed] = useState(false);
  const [confirmedMissing, setConfirmedMissing] = useState(false);
  const [zoomed, setZoomed] = useState(false);
  const mediaRef = useRef<HTMLMediaElement | null>(null);
  const probeAbortRef = useRef<AbortController | null>(null);

  // Only images auto-refresh on `imageEpoch` (AI turn end / window refocus); videos & audio stay mounted until manually reloaded.
  const revToken = kind === 'image'
    ? `${mediaRev ?? ''}-${imageEpoch}-${localRev}`
    : `${mediaRev ?? ''}-${localRev}`;
  const src = localMediaUrl(effectivePath, revToken);

  // Reset failure state if path changes (e.g. after rename) or user clicks reload / turn refreshes.
  useEffect(() => {
    setFailed(false);
    setConfirmedMissing(false);
  }, [effectivePath, localRev, mediaRev, imageEpoch]);

  // Properly detach <video>/<audio> decoder whenever src changes (key remount) or card unmounts.
  useEffect(() => {
    const el = mediaRef.current;
    return () => {
      if (!el || el.isConnected) return;
      el.pause();
      el.removeAttribute('src');
      el.load();
    };
  }, [src, kind]);

  useEffect(() => () => {
    probeAbortRef.current?.abort();
  }, []);

  const handleReload = useCallback(() => {
    probeAbortRef.current?.abort();
    setFailed(false);
    setConfirmedMissing(false);
    setLocalRev((n) => n + 1);
  }, []);
  const handleZoom = useCallback(() => {
    if (kind === 'image') setZoomed(true);
  }, [kind]);

  const openCtx = useCallback((x: number, y: number) => {
    onFileContextMenu?.({
      x,
      y,
      path: effectivePath,
      blockAt,
      mediaKind: kind,
      onReload: handleReload,
      onZoom: kind === 'image' ? handleZoom : undefined,
    });
  }, [onFileContextMenu, effectivePath, blockAt, kind, handleReload, handleZoom]);

  const handleContextMenu = useCallback((e: React.MouseEvent) => {
    if (!onFileContextMenu) return;
    e.preventDefault();
    e.stopPropagation();
    openCtx(e.clientX, e.clientY);
  }, [onFileContextMenu, openCtx]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent<HTMLElement>) => {
    if (onFileContextMenu && isContextMenuKey(e)) {
      e.preventDefault();
      e.stopPropagation();
      const pt = contextMenuPointForElement(e.currentTarget);
      openCtx(pt.x, pt.y);
    }
  }, [onFileContextMenu, openCtx]);

  const handleLoadError = useCallback(() => {
    setFailed(true);
    if (fallbackOnAnyError) {
      setConfirmedMissing(true);
      onMissing?.(pathKey);
      return;
    }
    if (!hideOnMissing) return;
    probeAbortRef.current?.abort();
    const ctrl = new AbortController();
    probeAbortRef.current = ctrl;
    void fetch(src, { method: 'HEAD', signal: ctrl.signal })
      .then((res) => {
        if (ctrl.signal.aborted) return;
        if (res.status === 404 || res.status === 400) {
          setConfirmedMissing(true);
          onMissing?.(pathKey);
        }
      })
      .catch(() => {
        // Network error / aborted: leave fallback visible so user can retry.
      });
  }, [fallbackOnAnyError, hideOnMissing, onMissing, pathKey, src]);

  const CardTag = inline ? 'span' : 'figure';
  const BarTag = inline ? 'span' : 'figcaption';
  const StageTag = inline ? 'span' : 'div';
  const isInProject = inProject ? inProject(effectivePath) : false;

  if (deleted) {
    return (
      <StageTag
        className={`sv-media-deleted ${compact ? 'is-compact' : ''} ${inline ? 'is-inline' : ''}`}
        data-testid="sv-media-deleted"
        data-file-path={effectivePath}
        data-private=""
      >
        <span>已删除 · {safeBase}</span>
        {onClearDeleted && (
          <button
            type="button"
            className="sv-media-mini-btn"
            data-testid="sv-media-recheck"
            onClick={() => {
              onClearDeleted(pathKey);
              handleReload();
            }}
            title="若文件已重新生成，点击重新加载"
          >
            重新检查
          </button>
        )}
      </StageTag>
    );
  }

  if (failed) {
    if (hideOnMissing && confirmedMissing) return null;
    return (
      <StageTag
        className={`sv-media-fallback ${compact ? 'is-compact' : ''} ${inline ? 'is-inline' : ''}`}
        data-testid="sv-media-fallback"
        data-file-path={effectivePath}
        data-private=""
        tabIndex={0}
        onContextMenu={handleContextMenu}
        onKeyDown={handleKeyDown}
        title={privacy ? safeBase : effectivePath}
      >
        <span className="sv-media-fallback-icon"><AttachmentIcon category={kind} /></span>
        <span className="sv-media-fallback-name">{displayName}</span>
        <span className="sv-media-fallback-hint">无法预览{mediaKindLabel(kind)}</span>
        <button type="button" className="sv-media-mini-btn" onClick={handleReload} title="重新加载">
          重试
        </button>
        {isInProject && onInspectFile ? (
          <button type="button" className="sv-media-mini-btn" onClick={() => onInspectFile(effectivePath)} title="在右侧面板查看">
            查看
          </button>
        ) : onOpenExternal ? (
          <button type="button" className="sv-media-mini-btn" onClick={() => onOpenExternal(effectivePath)} title="用系统默认程序打开">
            打开
          </button>
        ) : null}
      </StageTag>
    );
  }

  const fullTitle = privacy ? safeBase : effectivePath;

  const renderPrimaryOpenBtn = () => {
    if (isInProject && onInspectFile) {
      return (
        <button
          type="button"
          className="sv-media-act-btn"
          data-testid="sv-media-inspect"
          title="在右侧面板查看"
          aria-label="在右侧面板查看"
          onClick={(e) => {
            e.stopPropagation();
            onInspectFile(effectivePath);
          }}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M2.5 3.5h11v9h-11zM9.5 3.5v9" />
          </svg>
        </button>
      );
    }
    if (onOpenExternal) {
      return (
        <button
          type="button"
          className="sv-media-act-btn"
          data-testid="sv-media-open-external"
          title="用系统默认程序打开"
          aria-label="用系统默认程序打开"
          onClick={(e) => {
            e.stopPropagation();
            onOpenExternal(effectivePath);
          }}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M9.5 3h3.5v3.5M13 3 7.5 8.5M11.5 9.5V12.5a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1H6.5" />
          </svg>
        </button>
      );
    }
    return null;
  };

  const renderActionButtons = () => (
    <span className="sv-media-actions">
      <button
        type="button"
        className="sv-media-act-btn"
        data-testid="sv-media-reload"
        title="重新加载预览"
        aria-label="重新加载预览"
        onClick={(e) => {
          e.stopPropagation();
          handleReload();
        }}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M13 8a5 5 0 1 1-1.35-3.42M13 3.2v2.9h-2.9" />
        </svg>
      </button>
      {renderPrimaryOpenBtn()}
      {onFileContextMenu && (
        <button
          type="button"
          className="sv-media-act-btn"
          data-testid="sv-media-more"
          title="文件操作菜单"
          aria-label="文件操作菜单"
          onClick={(e) => {
            e.stopPropagation();
            const pt = contextMenuPointForElement(e.currentTarget);
            openCtx(pt.x, pt.y);
          }}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="4" cy="8" r="1.15" />
            <circle cx="8" cy="8" r="1.15" />
            <circle cx="12" cy="8" r="1.15" />
          </svg>
        </button>
      )}
    </span>
  );

  if (kind === 'image') {
    return (
      <>
        <CardTag
          className={`sv-media-card is-image ${compact ? 'is-compact' : ''} ${inline ? 'is-inline' : ''}`}
          data-testid="sv-media-card"
          data-media-kind="image"
          data-file-path={effectivePath}
          data-private=""
          onContextMenu={handleContextMenu}
          onKeyDown={handleKeyDown}
        >
          <button
            type="button"
            className="sv-media-img-stage"
            onClick={handleZoom}
            title={privacy ? `点击放大 ${safeBase}` : `点击放大 · ${effectivePath}（右键更多操作）`}
          >
            <img
              className="sv-media-img"
              src={src}
              alt={displayName}
              loading="lazy"
              decoding="async"
              draggable={false}
              onError={handleLoadError}
            />
          </button>
          <BarTag className="sv-media-bar" title={fullTitle}>
            <span className="sv-media-name">{displayName}</span>
            {renderActionButtons()}
          </BarTag>
        </CardTag>
        {zoomed && (
          <ImageLightbox
            src={src}
            alt={displayName}
            title={privacy ? safeBase : effectivePath}
            onClose={() => setZoomed(false)}
          />
        )}
      </>
    );
  }

  if (kind === 'video') {
    return (
      <CardTag
        className={`sv-media-card is-video ${compact ? 'is-compact' : ''} ${inline ? 'is-inline' : ''}`}
        data-testid="sv-media-card"
        data-media-kind="video"
        data-file-path={effectivePath}
        data-private=""
        onContextMenu={handleContextMenu}
        onKeyDown={handleKeyDown}
      >
        <StageTag className="sv-media-video-stage">
          <video
            ref={(el) => { mediaRef.current = el; }}
            key={src}
            className="sv-media-video"
            src={src}
            controls
            playsInline
            preload="metadata"
            onError={handleLoadError}
            onContextMenu={handleContextMenu}
          />
        </StageTag>
        <BarTag className="sv-media-bar" title={fullTitle}>
          <span className="sv-media-kind-tag">视频</span>
          <span className="sv-media-name">{displayName}</span>
          {renderActionButtons()}
        </BarTag>
      </CardTag>
    );
  }

  return (
    <CardTag
      className={`sv-media-card is-audio ${compact ? 'is-compact' : ''} ${inline ? 'is-inline' : ''}`}
      data-testid="sv-media-card"
      data-media-kind="audio"
      data-file-path={effectivePath}
      data-private=""
      onContextMenu={handleContextMenu}
      onKeyDown={handleKeyDown}
    >
      <StageTag className="sv-media-audio-head" title={fullTitle}>
        <span className="sv-media-kind-tag">音频</span>
        <span className="sv-media-name">{displayName}</span>
        {renderActionButtons()}
      </StageTag>
      <audio
        ref={(el) => { mediaRef.current = el; }}
        key={src}
        className="sv-media-audio"
        src={src}
        controls
        preload="metadata"
        onError={handleLoadError}
      />
    </CardTag>
  );
});

export const StreamMediaGallery = memo(function StreamMediaGallery({
  items,
  blockAt,
  mediaRev,
  imageEpoch = 0,
  privacy,
  pathMutations,
  onClearDeleted,
  inProject,
  onInspectFile,
  onOpenExternal,
  onFileContextMenu,
}: {
  items: StreamMediaItem[];
  blockAt?: number;
  mediaRev?: string | number;
  imageEpoch?: number;
  privacy: boolean;
  pathMutations?: readonly PathMutationEvent[];
  onClearDeleted?: (key: string) => void;
  inProject?: (absPath: string) => boolean;
  onInspectFile?: (filePath: string) => void;
  onOpenExternal?: (filePath: string) => void;
  onFileContextMenu?: (req: FileContextMenuRequest) => void;
}) {
  const [visibleLimit, setVisibleLimit] = useState(GALLERY_PAGE_SIZE);
  const [missingKeys, setMissingKeys] = useState<ReadonlySet<string>>(() => new Set());

  // Reset transient 404 hides when the underlying item list or image epoch refreshes.
  useEffect(() => {
    setMissingKeys((prev) => (prev.size === 0 ? prev : new Set()));
  }, [items, mediaRev, imageEpoch]);

  const handleMissing = useCallback((key: string) => {
    setMissingKeys((prev) => {
      if (prev.has(key)) return prev;
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  }, []);

  const visibleItems = items.filter((item) => {
    const eff = resolvePathAtBlock(item.path, blockAt, pathMutations);
    const key = normalizeMediaPathKey(eff.path);
    return !missingKeys.has(key);
  });

  if (visibleItems.length === 0) return null;

  const shown = visibleItems.slice(0, visibleLimit);
  const hiddenCount = visibleItems.length - shown.length;
  const single = shown.length === 1;

  return (
    <div
      className={`sv-media-gallery ${single ? 'is-single' : 'is-grid'}`}
      data-testid="sv-media-gallery"
    >
      {shown.map((item) => (
        <LocalMediaCard
          key={item.key}
          path={item.path}
          kind={item.kind}
          label={item.label}
          blockAt={blockAt}
          mediaRev={mediaRev}
          imageEpoch={imageEpoch}
          privacy={privacy}
          pathMutations={pathMutations}
          onClearDeleted={onClearDeleted}
          inProject={inProject}
          onInspectFile={onInspectFile}
          onOpenExternal={onOpenExternal}
          onFileContextMenu={onFileContextMenu}
          hideOnMissing
          onMissing={handleMissing}
        />
      ))}
      {hiddenCount > 0 && (
        <button
          type="button"
          className="sv-media-more-btn"
          data-testid="sv-media-expand"
          onClick={() => setVisibleLimit((n) => n + GALLERY_PAGE_SIZE)}
        >
          展开更多（剩余 {hiddenCount} 个媒体文件）
        </button>
      )}
    </div>
  );
});
