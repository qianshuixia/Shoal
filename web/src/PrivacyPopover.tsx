import { useEffect, useRef } from 'react';
import type { Project } from '../../shared/protocol.ts';
import { isProjectPrivate, setPrivacy, setPrivacyMode, usePrivacyState, type PrivacyMode } from './privacy.ts';

function EyeOffIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.2 8s2.2-3.7 5.8-3.7c1.1 0 2.1.35 2.95.88M13.8 8s-2.2 3.7-5.8 3.7c-1.1 0-2.1-.35-2.95-.88" />
      <path d="M6.6 6.6a2 2 0 0 0 2.8 2.8" />
      <path d="M2.4 2.4l11.2 11.2" />
    </svg>
  );
}

function EyeIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M1.8 8s2.3-3.9 6.2-3.9S14.2 8 14.2 8s-2.3 3.9-6.2 3.9S1.8 8 1.8 8z" />
      <circle cx="8" cy="8" r="1.9" />
    </svg>
  );
}

export function PrivacyPopover({
  projects,
  onToggleProjectPublic,
  onSetAllProjectsPublic,
  onClose,
}: {
  projects: readonly Project[];
  onToggleProjectPublic(project: Project): void;
  onSetAllProjectsPublic(privacyPublic: boolean): void;
  onClose(): void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const privacy = usePrivacyState();

  useEffect(() => {
    const away = (e: MouseEvent) => {
      const target = e.target as Element | null;
      if (!target) return;
      if (ref.current?.contains(target)) return;
      if (target.closest('[data-testid="privacy-toggle"], [data-testid="privacy-menu-btn"]')) return;
      onCloseRef.current();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
      }
    };
    document.addEventListener('mousedown', away);
    window.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', away);
      window.removeEventListener('keydown', onKey, true);
    };
  }, []);

  const protectedCount = projects.filter((p) => isProjectPrivate(p)).length;
  const allProtected = protectedCount === projects.length;
  const allPublic = protectedCount === 0;

  const pickMode = (mode: PrivacyMode) => {
    setPrivacyMode(mode);
    if (!privacy.on) setPrivacy(true);
  };

  return (
    <div
      className="privacy-popover"
      ref={ref}
      data-testid="privacy-popover"
      role="dialog"
      aria-label="隐私模式设置"
    >
      <div className="pp-head">
        <div className="pp-head-title">
          <span className="pp-head-ico">{privacy.on ? <EyeOffIcon /> : <EyeIcon />}</span>
          <span>隐私模式</span>
        </div>
        <button
          type="button"
          className={`ghost pp-switch-btn ${privacy.on ? 'on' : ''}`}
          data-testid="privacy-popover-toggle"
          aria-pressed={privacy.on}
          onClick={() => setPrivacy(!privacy.on)}
        >
          {privacy.on ? '已开启' : '已关闭'}
        </button>
      </div>

      <div className="pp-modes" role="radiogroup" aria-label="隐私遮挡范围">
        <button
          type="button"
          role="radio"
          aria-checked={privacy.mode === 'projects'}
          className={`pp-mode-card ${privacy.mode === 'projects' ? 'on' : ''}`}
          data-testid="privacy-mode-projects"
          onClick={() => pickMode('projects')}
        >
          <div className="pp-mode-top">
            <span className="pp-mode-name">仅项目名与路径</span>
            <span className="pp-mode-tag">推荐</span>
          </div>
          <span className="pp-mode-desc">仅遮挡受保护项目名称和本机路径，任务标题、状态与对话清晰可读</span>
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={privacy.mode === 'full'}
          className={`pp-mode-card ${privacy.mode === 'full' ? 'on' : ''}`}
          data-testid="privacy-mode-full"
          onClick={() => pickMode('full')}
        >
          <div className="pp-mode-top">
            <span className="pp-mode-name">全面打码</span>
            <span className="pp-mode-tag is-strict">严格</span>
          </div>
          <span className="pp-mode-desc">连同全部项目、任务标题、摘要、对话正文与文件列表一并模糊</span>
        </button>
      </div>

      {projects.length > 0 && (
        <div className={`pp-projects ${privacy.mode === 'full' ? 'is-overridden' : ''}`} data-testid="privacy-project-list">
          <div className="pp-sec-head">
            <span className="pp-sec-title">
              受保护项目
              <span className="pp-sec-count">{protectedCount}/{projects.length}</span>
            </span>
            <div className="pp-sec-actions">
              <button
                type="button"
                className="link pp-sec-btn"
                data-testid="privacy-protect-all"
                disabled={allProtected}
                onClick={() => onSetAllProjectsPublic(false)}
              >
                全部隐藏
              </button>
              <span className="pp-sec-sep" aria-hidden="true">·</span>
              <button
                type="button"
                className="link pp-sec-btn"
                data-testid="privacy-public-all"
                disabled={allPublic}
                onClick={() => onSetAllProjectsPublic(true)}
              >
                全部公开
              </button>
            </div>
          </div>
          {privacy.mode === 'full' && (
            <div className="pp-override-hint">当前为全面打码，所有项目均已遮挡；切回「仅项目名与路径」时按以下名单生效</div>
          )}
          <div className="pp-proj-list">
            {projects.map((p) => {
              const hidden = isProjectPrivate(p);
              return (
                <button
                  key={p.id}
                  type="button"
                  className={`pp-proj-row ${hidden ? 'is-hidden' : 'is-public'}`}
                  data-testid={`privacy-project-toggle-${p.id}`}
                  aria-pressed={hidden}
                  title={hidden ? '点击设为轻量隐私中保持可见' : '点击设为隐私模式中隐藏名称'}
                  onClick={() => onToggleProjectPublic(p)}
                >
                  <span className="pp-proj-name">{p.name}</span>
                  <span className={`pp-proj-pill ${hidden ? 'is-hidden' : 'is-public'}`}>
                    {hidden ? <EyeOffIcon /> : <EyeIcon />}
                    <span>{hidden ? '隐藏' : '公开'}</span>
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
