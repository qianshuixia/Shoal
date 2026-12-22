import { memo } from 'react';
import type { StreamBlock } from '../../../shared/protocol.ts';
import { StreamMarkdown } from '../StreamMarkdown.tsx';
import { fmtBlockTime } from './format.ts';
import type { FileContextMenuRequest, PathMutationEvent } from './media.ts';
import { useCopy } from './useCopy.ts';

export type AssistantBlock = Extract<StreamBlock, { kind: 'assistant' }>;

// The action footer lives INSIDE the sv-assistant element so `.sv-flow` stays flat and ends with sv-assistant.
export const AssistantMessage = memo(function AssistantMessage({
  block,
  blockAt,
  mediaEpoch,
  fresh,
  initialChars,
  isLatest,
  privacy,
  projectPath,
  pathMutations,
  onClearDeleted,
  inProject,
  onInspectFile,
  onOpenExternal,
  onFileContextMenu,
}: {
  block: AssistantBlock;
  blockAt: number;
  mediaEpoch: number;
  fresh: boolean;
  initialChars: number;
  isLatest: boolean;
  privacy: boolean;
  projectPath?: string;
  pathMutations?: readonly PathMutationEvent[];
  onClearDeleted?: (key: string) => void;
  inProject?: (absPath: string) => boolean;
  onInspectFile?: (filePath: string) => void;
  onOpenExternal?: (filePath: string) => void;
  onFileContextMenu?: (req: FileContextMenuRequest) => void;
}) {
  const { copied, copy } = useCopy();
  const time = fmtBlockTime(block.at);
  return (
    <div className={`sv-assistant ${isLatest ? 'is-latest' : ''}`} data-testid="sv-assistant" data-private="">
      <StreamMarkdown
        content={block.text}
        projectPath={projectPath}
        onInspectFile={onInspectFile}
        onOpenExternal={onOpenExternal}
        inProject={inProject}
        onFileContextMenu={onFileContextMenu}
        showMediaGallery
        blockAt={blockAt}
        mediaRev={block.at ?? block.id}
        imageEpoch={mediaEpoch}
        pathMutations={pathMutations}
        onClearDeleted={onClearDeleted}
        // Text already read in the live tail must not fade in from transparent a second time.
        animateEntrance={fresh && initialChars === 0}
        privacy={privacy}
      />
      <div className="sv-assistant-foot" data-testid="sv-assistant-foot">
        <button
          type="button"
          className={`sv-foot-btn ${copied ? 'is-ok' : ''}`}
          data-testid="sv-assistant-copy"
          title="复制 Markdown 原文"
          onClick={() => copy(block.text)}
        >
          {copied ? (
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5l3 3 6-6.5" /></svg>
          ) : (
            <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.6" /><path d="M10.5 5.5V4A1.5 1.5 0 009 2.5H4A1.5 1.5 0 002.5 4v5A1.5 1.5 0 004 10.5h1.5" /></svg>
          )}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
        {time && <span className="sv-foot-meta">{time}</span>}
        {block.model && <span className="sv-foot-meta sv-foot-model">{block.model}</span>}
      </div>
    </div>
  );
});
