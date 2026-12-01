import { memo, useState } from 'react';
import type { StreamBlock } from '../../../shared/protocol.ts';
import { StreamMarkdown } from '../StreamMarkdown.tsx';
import type { FileContextMenuRequest, PathMutationEvent } from './media.ts';

type CardStreamBlock = Extract<StreamBlock, { kind: 'card' }>;

const COLLAPSED_CHARS = 280;
const COLLAPSED_LINES = 4;

function needsCollapse(body: string): boolean {
  return body.length > COLLAPSED_CHARS || body.split('\n').length > COLLAPSED_LINES;
}

// Handoff / forward context cards: Markdown body, clamped to ~4 lines until expanded.
export const CardBlock = memo(function CardBlock({
  block,
  blockAt,
  mediaEpoch,
  privacy,
  projectPath,
  pathMutations,
  onClearDeleted,
  inProject,
  onInspectFile,
  onOpenExternal,
  onFileContextMenu,
}: {
  block: CardStreamBlock;
  blockAt: number;
  mediaEpoch: number;
  privacy: boolean;
  projectPath?: string;
  pathMutations?: readonly PathMutationEvent[];
  onClearDeleted?: (key: string) => void;
  inProject?: (absPath: string) => boolean;
  onInspectFile?: (filePath: string) => void;
  onOpenExternal?: (filePath: string) => void;
  onFileContextMenu?: (req: FileContextMenuRequest) => void;
}) {
  const [open, setOpen] = useState(false);
  const body = block.card.body;
  const collapsible = needsCollapse(body);
  return (
    <div className={`sv-card-note ${collapsible && !open ? 'is-clamped' : ''}`} data-testid="sv-card">
      <div className="sv-card-tag">{block.card.kind === 'handoff' ? '交接上下文' : '转发上下文'}</div>
      <div className="sv-card-body" data-private="">
        <StreamMarkdown
          content={body}
          projectPath={projectPath}
          onInspectFile={onInspectFile}
          onOpenExternal={onOpenExternal}
          inProject={inProject}
          onFileContextMenu={onFileContextMenu}
          showMediaGallery
          blockAt={blockAt}
          mediaRev={block.card.createdAt ?? block.id}
          imageEpoch={mediaEpoch}
          pathMutations={pathMutations}
          onClearDeleted={onClearDeleted}
          privacy={privacy}
        />
      </div>
      {collapsible && (
        <button type="button" className="sv-card-more" data-testid="sv-card-toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          {open ? '收起' : '展开全部'}
        </button>
      )}
    </div>
  );
});
