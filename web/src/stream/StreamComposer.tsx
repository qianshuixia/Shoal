import { useEffect, useRef, useState } from 'react';
import type { ClipboardEvent, KeyboardEvent, ReactNode, RefObject } from 'react';
import { useEffectiveComposerScene, type ComposerSceneState } from '../composerScene.ts';
import { ComposerSceneBridge } from '../composerScenes/ComposerSceneOverlay.tsx';
import type { StreamAttachment } from '../streamDrafts.ts';
import { AttachmentIcon } from './AttachmentIcon.tsx';
import { attachmentCategoryOf } from './attachments.ts';
import { localMediaUrl } from './media.ts';

export function StreamComposer({
  termBar,
  slashMenu,
  hasTermDraft,
  attachments,
  uploadingCount,
  privacy,
  imageEpoch = 0,
  thumbFor,
  onRemoveAttachment,
  onPickFiles,
  onTriggerSlash,
  onTriggerSkills,
  skillsOpen,
  textareaRef,
  input,
  onInputChange,
  onKeyDown,
  onPaste,
  disabled,
  placeholder,
  working,
  onInterrupt,
  sendDisabled,
  sendTitle,
  onSend,
  modelLabel,
  onSwitchToTerminal,
  sceneState,
}: {
  termBar: ReactNode;
  slashMenu?: ReactNode;
  hasTermDraft: boolean;
  attachments: StreamAttachment[];
  uploadingCount: number;
  privacy: boolean;
  imageEpoch?: number;
  thumbFor: (att: StreamAttachment) => string | undefined;
  onRemoveAttachment: (index: number) => void;
  onPickFiles: (files: File[]) => void;
  onTriggerSlash?: () => void;
  onTriggerSkills?: () => void;
  skillsOpen?: boolean;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  input: string;
  onInputChange: (value: string) => void;
  onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => void;
  onPaste: (e: ClipboardEvent<HTMLTextAreaElement>) => void;
  disabled: boolean;
  placeholder: string;
  working: boolean;
  onInterrupt?: () => void;
  sendDisabled: boolean;
  sendTitle: string;
  onSend: () => void;
  modelLabel: string;
  onSwitchToTerminal: () => void;
  sceneState?: ComposerSceneState;
}) {
  const cardRef = useRef<HTMLDivElement>(null);
  const composerScene = useEffectiveComposerScene();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [brokenThumbs, setBrokenThumbs] = useState<ReadonlySet<string>>(() => new Set());
  const localThumbRevRef = useRef<Map<string, number>>(new Map());

  // Prune removed local attachment paths so re-referencing an edited file gets a fresh rev,
  // and clear transient broken-thumb marks when imageEpoch refreshes.
  useEffect(() => {
    const live = new Set(attachments.filter((a) => a.kind === 'local').map((a) => a.value));
    for (const k of localThumbRevRef.current.keys()) {
      if (!live.has(k)) localThumbRevRef.current.delete(k);
    }
  }, [attachments]);

  useEffect(() => {
    setBrokenThumbs((prev) => (prev.size === 0 ? prev : new Set()));
  }, [imageEpoch]);

  const revForLocal = (val: string): string => {
    let r = localThumbRevRef.current.get(val);
    if (r === undefined) {
      r = Date.now();
      localThumbRevRef.current.set(val, r);
    }
    return `${r}-${imageEpoch}`;
  };
  return (
    <div
      ref={cardRef}
      className={`sv-composer ${hasTermDraft ? 'has-term-draft' : ''}`}
      data-testid="sv-composer"
    >
      {sceneState && composerScene !== 'none' && (
        <ComposerSceneBridge cardRef={cardRef} sceneId={composerScene} state={sceneState} />
      )}
      {slashMenu}
      {termBar}
      {(attachments.length > 0 || uploadingCount > 0) && (
        <div className="sv-attach-list" data-testid="sv-attach-list">
          {attachments.map((att, i) => {
            const cat = attachmentCategoryOf(att.label);
            const localThumb = att.kind === 'local' && cat === 'image' && !brokenThumbs.has(att.value)
              ? localMediaUrl(att.value, revForLocal(att.value))
              : undefined;
            const thumb = cat === 'image' ? (thumbFor(att) ?? localThumb) : undefined;
            return (
              <span
                key={`${att.kind}-${att.value}-${i}`}
                className={`sv-attach-chip is-${cat} ${thumb ? 'has-thumb' : ''}`}
                data-testid="sv-attach-chip"
                data-kind={att.kind}
                data-category={cat}
                title={privacy ? undefined : att.kind === 'local' ? att.value : `已上传附件 · ${att.label}`}
              >
                {thumb ? (
                  <img
                    className="sv-attach-thumb"
                    src={thumb}
                    alt=""
                    width={36}
                    height={36}
                    draggable={false}
                    data-private=""
                    onError={() => {
                      if (localThumb && thumb === localThumb) {
                        setBrokenThumbs((prev) => {
                          if (prev.has(att.value)) return prev;
                          const next = new Set(prev);
                          next.add(att.value);
                          return next;
                        });
                      }
                    }}
                  />
                ) : (
                  <span className="sv-attach-icon">
                    <AttachmentIcon category={cat} />
                  </span>
                )}
                <span className="sv-attach-name" data-private="">{att.label}</span>
                <button type="button" aria-label={`移除附件 ${att.label}`} onClick={() => onRemoveAttachment(i)}>
                  ×
                </button>
              </span>
            );
          })}
          {uploadingCount > 0 && (
            <span className="sv-attach-chip is-uploading" data-testid="sv-attach-uploading">
              正在添加附件…
            </span>
          )}
        </div>
      )}
      <textarea
        ref={textareaRef}
        className="sv-textarea"
        data-testid="sv-input"
        data-private=""
        rows={1}
        disabled={disabled}
        placeholder={placeholder}
        value={input}
        onChange={(e) => onInputChange(e.target.value)}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
      />
      <div className="sv-composer-bar">
        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          data-testid="sv-attach-input"
          onChange={(e) => {
            const files = [...(e.target.files ?? [])];
            e.target.value = '';
            if (files.length > 0) onPickFiles(files);
          }}
        />
        <button
          type="button"
          className="sv-attach-add"
          data-testid="sv-attach-add"
          title="添加图片或文件（也可粘贴、拖入）"
          aria-label="添加附件"
          disabled={disabled}
          onClick={() => fileInputRef.current?.click()}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.2v9.6M3.2 8h9.6" /></svg>
        </button>
        {onTriggerSlash && (
          <button
            type="button"
            className="sv-slash-trigger"
            data-testid="sv-slash-trigger"
            title="插入斜杠命令 (/)"
            aria-label="斜杠命令"
            disabled={disabled}
            onMouseDown={(e) => e.preventDefault()}
            onClick={onTriggerSlash}
          >
            /
          </button>
        )}
        {onTriggerSkills && (
          <button
            type="button"
            className={`sv-skill-trigger ${skillsOpen ? 'is-open' : ''}`}
            data-testid="sv-skill-trigger"
            title="速选本机已安装的技能（支持中文关键词搜索，自动适配 / 与 Codex $ 前缀）"
            aria-label="技能速选"
            aria-expanded={Boolean(skillsOpen)}
            disabled={disabled}
            onMouseDown={(e) => e.preventDefault()}
            onClick={onTriggerSkills}
          >
            技能
          </button>
        )}
        <span className="sv-composer-hint">Enter 发送 · Shift+Enter 换行 · / 或 $ 命令与技能</span>
        <div className="sv-composer-btns">
          {working && onInterrupt && (
            <button
              type="button"
              className="sv-stop-btn"
              data-testid="sv-stop"
              title="向原生 CLI 发送 Esc 中断当前步骤（不关闭会话）"
              onClick={onInterrupt}
            >
              <span className="sv-stop-sq" aria-hidden="true" />
              停止
            </button>
          )}
          <button
            type="button"
            className="sv-send-btn"
            data-testid="sv-send"
            disabled={sendDisabled}
            title={sendTitle}
            onClick={onSend}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M8 12.5V3.5M4 7.5L8 3.5l4 4" />
            </svg>
          </button>
        </div>
      </div>
      <div className="sv-composer-meta">
        <span className="sv-meta-model">{modelLabel}</span>
        <span className="sv-meta-right">
          <span className="sv-meta-badge">原生 CLI 双源视图</span>
          <button type="button" className="sv-meta-link" onClick={onSwitchToTerminal}>
            切到终端 (Alt+M)
          </button>
        </span>
      </div>
    </div>
  );
}
