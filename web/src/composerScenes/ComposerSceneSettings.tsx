import { useEffect, useMemo, useRef, useState } from 'react';
import {
  LANTERN_FAIR_META,
  setComposerScene,
  setComposerScenePreview,
  useComposerScene,
  useComposerScenePreview,
  type ComposerSceneActivity,
  type ComposerSceneState,
} from '../composerScene.ts';
import { ComposerSceneBridge } from './ComposerSceneOverlay.tsx';
import './composerScenes.css';

/**
 * Compact one-click Lantern Fair toggle row embedded in the topbar BackdropPopover.
 */
export function ComposerSceneQuickStrip() {
  const saved = useComposerScene();
  const preview = useComposerScenePreview();
  const savedOn = saved === 'lantern-fair';
  const shownOn = (preview ?? saved) === 'lantern-fair';

  return (
    <div
      className="bp-lantern-row"
      data-testid="backdrop-quick-festival"
      onMouseLeave={() => setComposerScenePreview(null)}
    >
      <div className="bp-lantern-info">
        <span className={`bp-lantern-dot ${shownOn ? '' : 'off'}`} aria-hidden="true" />
        <span>{LANTERN_FAIR_META.label}</span>
        <span className="bp-lantern-sub">输入框微缩景</span>
      </div>
      <button
        type="button"
        className={`bp-lantern-toggle ${savedOn ? 'on' : ''}`}
        aria-pressed={savedOn}
        data-testid="composer-scene-quick-toggle"
        title={LANTERN_FAIR_META.desc}
        onMouseEnter={() => setComposerScenePreview(savedOn ? 'none' : 'lantern-fair')}
        onFocus={() => setComposerScenePreview(savedOn ? 'none' : 'lantern-fair')}
        onClick={() => setComposerScene(savedOn ? 'none' : 'lantern-fair')}
      >
        {savedOn ? '已开启' : '已关闭'}
      </button>
    </div>
  );
}

/**
 * Settings card in Settings -> 外观与氛围 for Lantern Fair (上元灯市),
 * featuring a live interactive sandbox stage for testing thinking, iron-flower fireworks,
 * context firecracker length, and compaction burn.
 */
export function ComposerSceneSettingsCard({ visible }: { visible: boolean }) {
  const saved = useComposerScene();
  const enabled = saved === 'lantern-fair';
  const previewCardRef = useRef<HTMLDivElement>(null);
  const compactTimerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (compactTimerRef.current !== null) {
      window.clearTimeout(compactTimerRef.current);
      compactTimerRef.current = null;
    }
  }, []);

  const [demoActivity, setDemoActivity] = useState<ComposerSceneActivity>('idle');
  const [demoPct, setDemoPct] = useState(60);
  const [demoCompleteSeq, setDemoCompleteSeq] = useState(0);
  const [demoCompactSeq, setDemoCompactSeq] = useState(0);

  const sandboxState = useMemo<ComposerSceneState>(() => ({
    activity: demoActivity,
    usedPercent: demoPct,
    cacheHitRate: 0.85,
    completeSeq: demoCompleteSeq,
    compactSeq: demoCompactSeq,
    obstructed: false,
    typingDense: false,
  }), [demoActivity, demoPct, demoCompleteSeq, demoCompactSeq]);

  const triggerCompleteDemo = () => {
    setDemoActivity('idle');
    setDemoCompleteSeq((n) => n + 1);
  };

  const triggerCompactDemo = () => {
    if (compactTimerRef.current !== null) {
      window.clearTimeout(compactTimerRef.current);
      compactTimerRef.current = null;
    }
    if (demoPct >= 30) {
      setDemoPct(10);
      setDemoCompactSeq((n) => n + 1);
    } else {
      setDemoPct(80);
      compactTimerRef.current = window.setTimeout(() => {
        compactTimerRef.current = null;
        setDemoPct(10);
        setDemoCompactSeq((n) => n + 1);
      }, 120);
    }
  };

  return (
    <div className="settings-card cs-settings-card" data-testid="setting-composer-scene">
      <div className="settings-subcard-head">
        <div className="settings-subcard-title-row">
          <span className="settings-subcard-title">{LANTERN_FAIR_META.label} · 输入框微缩景</span>
          <span className="settings-inline-badge" data-testid="composer-scene-badge">
            {enabled ? '已开启' : '已关闭'}
          </span>
        </div>
        <div className="cli-perm-seg" role="group" aria-label="上元灯市微缩景开关" data-testid="composer-scene-switch">
          <button
            type="button"
            className={`cli-perm-btn ${enabled ? 'on is-full' : ''}`}
            aria-pressed={enabled}
            data-testid="composer-scene-opt-lantern-fair"
            onClick={() => setComposerScene('lantern-fair')}
          >
            开启
          </button>
          <button
            type="button"
            className={`cli-perm-btn ${!enabled ? 'on is-normal' : ''}`}
            aria-pressed={!enabled}
            data-testid="composer-scene-opt-none"
            onClick={() => setComposerScene('none')}
          >
            关闭
          </button>
        </div>
      </div>

      {/* Interactive Live Preview Stage */}
      <div className="cs-preview-wrap" data-testid="composer-scene-preview">
        <div className="cs-preview-badge-row">
          <span className="cs-preview-title">
            <span
              className="cs-preview-dot"
              style={{ background: enabled ? LANTERN_FAIR_META.accent : 'var(--text-3)' }}
            />
            <span>
              {enabled ? `${LANTERN_FAIR_META.label}（${LANTERN_FAIR_META.festivalTag}）` : '已关闭输入框微缩景'}
            </span>
          </span>
          <span className="cs-preview-credit">{LANTERN_FAIR_META.credit}</span>
        </div>

        {enabled ? (
          <div
            ref={previewCardRef}
            className="sv-composer cs-preview-composer"
            data-testid="composer-scene-preview-card"
          >
            {visible && (
              <ComposerSceneBridge
                cardRef={previewCardRef}
                sceneId="lantern-fair"
                state={sandboxState}
                preview
              />
            )}
            <div className="cs-preview-fake-input">
              {demoActivity === 'thinking'
                ? 'AI 正在思考与调用工具，红衣游人提灯穿街过桥进茶楼…'
                : '在此输入消息，按 Enter 发送 · 拖拽下方滑块可试看檐角鞭炮水位与压缩燃放'}
            </div>
            <div className="sv-composer-bar">
              <span className="sv-composer-hint">上下文水位 {demoPct}% · 试玩预览台</span>
              <div className="sv-composer-btns">
                {demoActivity === 'thinking' && (
                  <span className="sv-stop-btn" aria-hidden="true">
                    <span className="sv-stop-sq" />
                    思考中
                  </span>
                )}
              </div>
            </div>
          </div>
        ) : (
          <div className="cs-preview-empty">
            点右上角「开启」即可在对话输入框上沿点亮上元灯市，并在此试玩打铁花与鞭炮燃放
          </div>
        )}
      </div>

      {/* Interactive Sandbox Controls */}
      <div className="cs-sandbox-bar">
        <div className="cs-sandbox-group" role="group" aria-label="状态模拟">
          <button
            type="button"
            className={`cs-sandbox-btn ${demoActivity === 'idle' ? 'on' : ''}`}
            disabled={!enabled}
            data-testid="composer-scene-demo-idle"
            onClick={() => setDemoActivity('idle')}
          >
            空闲态
          </button>
          <button
            type="button"
            className={`cs-sandbox-btn ${demoActivity === 'thinking' ? 'on' : ''}`}
            disabled={!enabled}
            data-testid="composer-scene-demo-thinking"
            onClick={() => setDemoActivity('thinking')}
          >
            AI 思考中
          </button>
          <button
            type="button"
            className="cs-sandbox-btn"
            disabled={!enabled}
            data-testid="composer-scene-demo-complete"
            onClick={triggerCompleteDemo}
          >
            打铁花庆典
          </button>
          <button
            type="button"
            className="cs-sandbox-btn"
            disabled={!enabled}
            data-testid="composer-scene-demo-compact"
            onClick={triggerCompactDemo}
          >
            模拟压缩燃放
          </button>
        </div>

        <label className="cs-sandbox-slider">
          <span>上下文 {demoPct}%</span>
          <input
            type="range"
            min={0}
            max={100}
            step={5}
            value={demoPct}
            disabled={!enabled}
            data-testid="composer-scene-demo-pct"
            onChange={(e) => setDemoPct(Number(e.target.value))}
          />
        </label>
      </div>

      {/* 4-Stage Story Legend */}
      <div className="cs-story-grid" data-testid="composer-scene-story">
        <div className="cs-story-item">
          <span className="cs-story-k">空闲陪伴</span>
          <span className="cs-story-v">{LANTERN_FAIR_META.storyIdle}</span>
        </div>
        <div className="cs-story-item">
          <span className="cs-story-k">AI 思考 / 工具调用</span>
          <span className="cs-story-v">{LANTERN_FAIR_META.storyWork}</span>
        </div>
        <div className="cs-story-item">
          <span className="cs-story-k">回合完成庆典</span>
          <span className="cs-story-v">{LANTERN_FAIR_META.storyComplete}</span>
        </div>
        <div className="cs-story-item">
          <span className="cs-story-k">上下文水位与压缩</span>
          <span className="cs-story-v">{LANTERN_FAIR_META.storyContext}</span>
        </div>
      </div>

      <div className="settings-card-foot">
        <span className="field-hint">
          默认开启并独立留出上方净空，绝不遮挡任务清单或消息内容；关闭后零资源加载与零画布开销，支持系统「减弱动态效果」。
        </span>
      </div>
    </div>
  );
}
