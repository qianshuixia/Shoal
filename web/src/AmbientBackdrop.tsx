import { memo, useEffect, useRef, useState } from 'react';
import {
  BACKDROP_INTENSITIES,
  BACKDROP_PRESETS,
  presetMetaOf,
  setBackdropEffect,
  setBackdropIntensity,
  setBackdropPreview,
  useBackdropEffect,
  useBackdropIntensity,
  useBackdropPreview,
  useEffectiveBackdropEffect,
  type BackdropEffect,
  type BackdropIntensity,
} from './backdrop.ts';
import { BackdropEngine, remainingFrameDelayMs, type BackdropLedge, type BackdropVariant } from './backdropEngine.ts';
import { setUiTheme, useUiTheme, type UiTheme } from './theme.ts';
import { refreshAllTerminalCanvases } from './terms.ts';

export function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = () => setReduced(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  return reduced;
}

export function BackdropIcon({ effect, className }: { effect: BackdropEffect; className?: string }) {
  const cls = className ? `backdrop-ico ${className}` : 'backdrop-ico';
  switch (effect) {
    case 'none':
      return (
        <svg className={cls} viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="8" cy="8" r="5.25" />
          <path d="M4.6 11.4 11.4 4.6" />
        </svg>
      );
    case 'meteors':
      return (
        <svg className={cls} viewBox="0 0 16 16" aria-hidden="true">
          <path d="M13.5 2.5 5.4 10.6" />
          <path d="M10.5 2.6 7 6.1" opacity="0.55" />
          <path d="M4.2 10.3v3M2.7 11.8h3" />
          <circle cx="12.5" cy="11.2" r="0.8" fill="currentColor" stroke="none" />
          <circle cx="3.8" cy="4.4" r="0.7" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'snow':
      return (
        <svg className={cls} viewBox="0 0 16 16" aria-hidden="true">
          <path d="M8 2.2v11.6M2.9 5.1l10.2 5.8M13.1 5.1 2.9 10.9" />
          <path d="M6.6 3.6 8 4.8l1.4-1.2M6.6 12.4 8 11.2l1.4 1.2" />
        </svg>
      );
    case 'aurora':
      return (
        <svg className={cls} viewBox="0 0 16 16" aria-hidden="true">
          <path d="M2 10.2c2-3.4 4.2-3.4 6 0s4 3.4 6 0" />
          <path d="M2.4 6.6c1.9-2.8 3.9-2.8 5.6 0s3.7 2.8 5.6 0" opacity="0.62" />
          <circle cx="12.2" cy="3.1" r="0.75" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'fireflies':
      return (
        <svg className={cls} viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="5.2" cy="5.5" r="1.4" fill="currentColor" stroke="none" />
          <circle cx="5.2" cy="5.5" r="3" opacity="0.45" />
          <circle cx="11.2" cy="10.2" r="1.6" fill="currentColor" stroke="none" />
          <circle cx="11.2" cy="10.2" r="3.2" opacity="0.4" />
          <circle cx="11.4" cy="4.3" r="0.9" fill="currentColor" stroke="none" opacity="0.8" />
        </svg>
      );
    case 'rain':
      return (
        <svg className={cls} viewBox="0 0 16 16" aria-hidden="true">
          <path d="M5.2 2.8 3.8 7.6M9 2.4 7.3 8.4M12.6 3.4 11.2 8.2" />
          <ellipse cx="8" cy="12.2" rx="4.6" ry="1.5" opacity="0.7" />
        </svg>
      );
  }
}

interface BackdropCanvasProps {
  effect: BackdropEffect;
  intensity: BackdropIntensity;
  theme: UiTheme;
  variant: BackdropVariant;
  active?: boolean;
  className?: string;
  testId?: string;
}

// Samples stable horizontal UI ledges (topbar sill, pane roofs, visible project card tops) strictly outside rAF loops.
function collectUiLedges(): BackdropLedge[] {
  if (typeof document === 'undefined') return [];
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const out: BackdropLedge[] = [];

  const topbar = document.querySelector<HTMLElement>('.topbar');
  if (topbar) {
    const r = topbar.getBoundingClientRect();
    if (r.height > 0 && r.bottom > 8 && r.bottom < vh) {
      out.push({ left: Math.max(0, r.left), right: Math.min(vw, r.right), y: r.bottom });
    }
  }

  for (const el of document.querySelectorAll<HTMLElement>('.pane, .inspector')) {
    const r = el.getBoundingClientRect();
    if (r.width > 40 && r.height > 40 && r.top > 8 && r.top < vh - 20) {
      out.push({ left: Math.max(0, r.left), right: Math.min(vw, r.right), y: r.top });
    }
  }

  let cardCount = 0;
  for (const el of document.querySelectorAll<HTMLElement>('.side-list .group')) {
    if (cardCount >= 5) break;
    const r = el.getBoundingClientRect();
    if (r.width > 40 && r.height > 20 && r.top > 44 && r.top < vh - 36) {
      out.push({ left: Math.max(0, r.left), right: Math.min(vw, r.right), y: r.top });
      cardCount++;
    }
  }
  return out;
}

export function BackdropCanvas({
  effect,
  intensity,
  theme,
  variant,
  active = true,
  className,
  testId,
}: BackdropCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const engineRef = useRef<BackdropEngine | null>(null);
  const reducedMotion = useReducedMotion();

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const engine = engineRef.current ?? new BackdropEngine({
      effect,
      intensity,
      theme,
      variant,
      reducedMotion,
    });
    engineRef.current = engine;
    engine.setConfig({ effect, intensity, theme, variant, reducedMotion });

    let cssW = 0;
    let cssH = 0;
    let scale = 1;

    const needsLedges =
      active &&
      intensity !== 'subtle' &&
      (effect === 'snow' || effect === 'rain' || effect === 'fireflies');

    const syncLedges = () => {
      if (!needsLedges) {
        engine.setLedges([]);
        return;
      }
      if (variant === 'preview') {
        engine.setLedges([
          { left: cssW * 0.31, right: cssW * 0.96, y: cssH * 0.08 },
          { left: cssW * 0.03, right: cssW * 0.28, y: cssH * 0.32 },
        ]);
      } else {
        engine.setLedges(collectUiLedges());
      }
    };

    const syncSize = () => {
      const rect = variant === 'fullscreen'
        ? { width: window.innerWidth, height: window.innerHeight }
        : canvas.getBoundingClientRect();
      const nextW = Math.max(1, Math.round(rect.width));
      const nextH = Math.max(1, Math.round(rect.height));
      const nextScale = engine.recommendedDpr(window.devicePixelRatio || 1);
      if (nextW === cssW && nextH === cssH && nextScale === scale) return;
      cssW = nextW;
      cssH = nextH;
      scale = nextScale;
      canvas.width = Math.max(1, Math.round(cssW * scale));
      canvas.height = Math.max(1, Math.round(cssH * scale));
      ctx.setTransform(scale, 0, 0, scale, 0, 0);
      syncLedges();
      engine.resize(cssW, cssH);
      engine.render(ctx);
    };

    syncSize();
    syncLedges();

    let rafId = 0;
    let timerId = 0;
    let lastTs = 0;
    let frames = 0;
    let windowFocused = true;
    let stopped = false;

    const renderOnce = () => {
      ctx.setTransform(scale, 0, 0, scale, 0, 0);
      engine.render(ctx);
      frames++;
      canvas.dataset.frames = String(frames);
    };

    if (!active || effect === 'none') {
      ctx.clearRect(0, 0, cssW, cssH);
      canvas.dataset.running = 'false';
      return;
    }

    // Draw frame 1 synchronously so screenshots & first paint never flash blank.
    renderOnce();

    const shouldAnimate = !reducedMotion && document.visibilityState !== 'hidden';
    canvas.dataset.running = shouldAnimate ? 'true' : 'false';

    const effectiveFps = () => {
      const baseFps = engine.recommendedFps();
      if (baseFps <= 0) return 0;
      return variant === 'fullscreen' && !windowFocused ? Math.min(8, baseFps) : baseFps;
    };

    const scheduleAfter = (delayMs: number) => {
      if (stopped || reducedMotion || document.visibilityState === 'hidden') return;
      if (!Number.isFinite(delayMs)) return;
      // Sleep off the rAF loop when waiting longer than a 60Hz frame so Blink stays idle between ticks.
      if (delayMs >= 16) {
        const waitMs = Math.max(4, Math.floor(delayMs - 6));
        timerId = window.setTimeout(() => {
          timerId = 0;
          if (!stopped && !rafId) rafId = requestAnimationFrame(tick);
        }, waitMs);
      } else {
        rafId = requestAnimationFrame(tick);
      }
    };

    const scheduleNext = () => {
      const fps = effectiveFps();
      if (fps <= 0) return;
      scheduleAfter(1000 / fps);
    };

    const tick = (ts: number) => {
      rafId = 0;
      if (stopped || document.visibilityState === 'hidden') {
        lastTs = 0;
        canvas.dataset.running = 'false';
        return;
      }
      const fps = effectiveFps();
      if (fps <= 0) {
        canvas.dataset.running = 'false';
        return;
      }
      const remaining = remainingFrameDelayMs(ts, lastTs, fps);
      if (remaining > 0) {
        scheduleAfter(remaining);
        return;
      }
      const dt = lastTs ? (ts - lastTs) / 1000 : 1 / fps;
      lastTs = ts;
      engine.step(dt);
      ctx.setTransform(scale, 0, 0, scale, 0, 0);
      engine.render(ctx);
      frames++;
      if (frames <= 6 || frames % 8 === 0) canvas.dataset.frames = String(frames);
      scheduleNext();
    };

    const start = () => {
      if (stopped || reducedMotion || document.visibilityState === 'hidden' || rafId || timerId) return;
      lastTs = 0;
      canvas.dataset.running = 'true';
      rafId = requestAnimationFrame(tick);
    };

    const stop = () => {
      if (timerId) {
        clearTimeout(timerId);
        timerId = 0;
      }
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      canvas.dataset.running = 'false';
    };

    const onVisibility = () => {
      if (document.visibilityState === 'hidden') stop();
      else {
        syncSize();
        start();
      }
    };

    const onBlur = () => { windowFocused = false; };
    const onFocus = () => {
      const wasBlurred = !windowFocused;
      windowFocused = true;
      if (wasBlurred && timerId) {
        clearTimeout(timerId);
        timerId = 0;
        if (!stopped && !rafId && !reducedMotion && document.visibilityState !== 'hidden') {
          rafId = requestAnimationFrame(tick);
        }
      }
    };

    const onResize = () => {
      syncSize();
    };

    let ro: ResizeObserver | null = null;
    let ledgeTimer = 0;
    let scrollThrottle = 0;
    const onSideScroll = () => {
      if (!needsLedges || scrollThrottle) return;
      scrollThrottle = window.setTimeout(() => {
        scrollThrottle = 0;
        if (!stopped && document.visibilityState !== 'hidden') syncLedges();
      }, 240);
    };
    const sideList = variant === 'fullscreen' && needsLedges ? document.querySelector('.side-list') : null;
    if (variant === 'preview' && typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(onResize);
      ro.observe(canvas);
    } else {
      window.addEventListener('resize', onResize, { passive: true });
      window.addEventListener('blur', onBlur);
      window.addEventListener('focus', onFocus);
      sideList?.addEventListener('scroll', onSideScroll, { passive: true });
      if (needsLedges) {
        ledgeTimer = window.setInterval(() => {
          if (!stopped && document.visibilityState !== 'hidden') syncLedges();
        }, 3000);
      }
    }
    document.addEventListener('visibilitychange', onVisibility);

    if (shouldAnimate) start();

    return () => {
      stopped = true;
      stop();
      if (ledgeTimer) clearInterval(ledgeTimer);
      if (scrollThrottle) clearTimeout(scrollThrottle);
      ro?.disconnect();
      sideList?.removeEventListener('scroll', onSideScroll);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [effect, intensity, theme, variant, active, reducedMotion]);

  return (
    <canvas
      ref={canvasRef}
      className={className}
      data-testid={testId}
      data-effect={effect}
      data-intensity={intensity}
      aria-hidden="true"
    />
  );
}

// Full-viewport ambient layer; unmounts completely when effect is "none" and flushes live WebGL2 terminals once.
export const AmbientBackdrop = memo(function AmbientBackdrop() {
  const effect = useEffectiveBackdropEffect();
  const intensity = useBackdropIntensity();
  const theme = useUiTheme();
  const hasFrame = effect !== 'none' && intensity !== 'subtle';
  const prevStateRef = useRef<{ effect: BackdropEffect; hasFrame: boolean }>({ effect, hasFrame });
  const flushRafRef = useRef<number>(0);

  useEffect(() => {
    const prev = prevStateRef.current;
    prevStateRef.current = { effect, hasFrame };
    // Clear any stale DirectComposition frame left on top of WebView2 xterm WebGL2 canvases whenever an overlay layer unmounts.
    // Keep any queued flush alive across subsequent rapid preset/tier switches until it executes or this component unmounts.
    if (((prev.effect !== 'none' && effect === 'none') || (prev.hasFrame && !hasFrame)) && !flushRafRef.current) {
      flushRafRef.current = requestAnimationFrame(() => {
        flushRafRef.current = 0;
        refreshAllTerminalCanvases();
      });
    }
  }, [effect, hasFrame]);

  useEffect(() => () => {
    if (flushRafRef.current) {
      cancelAnimationFrame(flushRafRef.current);
      flushRafRef.current = 0;
    }
  }, []);

  if (effect === 'none') return null;

  return (
    <>
      {hasFrame && (
        <div
          className="ambient-frame"
          data-testid="ambient-frame"
          data-effect={effect}
          data-intensity={intensity}
          aria-hidden="true"
        />
      )}
      <BackdropCanvas
        effect={effect}
        intensity={intensity}
        theme={theme}
        variant="fullscreen"
        active
        className="ambient-backdrop"
        testId="ambient-backdrop"
      />
    </>
  );
});

// Compact mini-workbench preview used inside both the topbar popover and the Settings Appearance tab.
function MiniWorkbenchPreview({
  effect,
  intensity,
  theme,
  active,
  compact = false,
  previewing = false,
  mode = 'term',
}: {
  effect: BackdropEffect;
  intensity: BackdropIntensity;
  theme: UiTheme;
  active: boolean;
  compact?: boolean;
  previewing?: boolean;
  mode?: 'term' | 'stream';
}) {
  const meta = presetMetaOf(effect);
  const intensityMeta = BACKDROP_INTENSITIES.find((x) => x.id === intensity) ?? BACKDROP_INTENSITIES[1];
  const hasFrame = effect !== 'none' && intensity !== 'subtle';
  return (
    <div
      className={`bp-stage ${compact ? 'is-compact' : ''} is-${theme}`}
      data-testid={compact ? 'backdrop-popover-preview' : 'appearance-preview-stage'}
      data-preview-effect={effect}
      data-stage-effect={effect}
      data-stage-intensity={intensity}
    >
      <div className="bp-stage-chrome" aria-hidden="true">
        <div className="bp-stage-side">
          <div className="bp-skel-head" />
          <div className="bp-skel-card is-active">
            <span className="bp-skel-dot" />
            <span className="bp-skel-bar w-68" />
          </div>
          <div className="bp-skel-card">
            <span className="bp-skel-bar w-52" />
          </div>
          {!compact && (
            <div className="bp-skel-card">
              <span className="bp-skel-bar w-60" />
            </div>
          )}
        </div>
        <div className="bp-stage-main">
          <div className="bp-stage-pane-head">
            <span className="bp-skel-bar w-36" />
            <span className="bp-skel-pill" />
          </div>
          {mode === 'term' ? (
            <div className="bp-stage-code">
              <div className="bp-code-line">
                <span className="bp-tok-prompt">❯</span>
                <span className="bp-tok-cmd">shoal status --active</span>
              </div>
              <div className="bp-code-line">
                <span className="bp-tok-ok">✓</span>
                <span className="bp-tok-dim">{compact ? 'claude · ready' : 'claude · midnight workbench ready'}</span>
              </div>
              {!compact && (
                <>
                  <div className="bp-code-line">
                    <span className="bp-tok-key">const</span>
                    <span className="bp-tok-id"> ambience</span>
                    <span className="bp-tok-dim"> = </span>
                    <span className="bp-tok-str">&apos;{effect}&apos;</span>
                    <span className="bp-tok-dim">;</span>
                  </div>
                  <div className="bp-code-line">
                    <span className="bp-tok-dim">// 柔和留白氛围，保持代码锐利易读</span>
                  </div>
                </>
              )}
            </div>
          ) : (
            <div className="bp-stage-stream">
              <div className="bp-chat-user">优化工作台背景氛围，既柔和又有存在感</div>
              <div className="bp-chat-ai">
                <span className="bp-tok-ok">●</span> 已切换至「{meta.label} · {intensityMeta.label}」，{effect === 'none' ? '零额外开销，还原纯净暗色阅读面。' : meta.uiTrait}
              </div>
            </div>
          )}
        </div>
      </div>

      {hasFrame && <div className="bp-stage-frame" aria-hidden="true" />}

      {effect !== 'none' && (
        <BackdropCanvas
          effect={effect}
          intensity={intensity}
          theme={theme}
          variant="preview"
          active={active}
          className="bp-stage-canvas"
          testId={compact ? 'backdrop-popover-canvas' : 'appearance-preview-canvas'}
        />
      )}

      <div className="bp-stage-caption">
        <span className={`bp-stage-tag ${previewing ? 'is-preview' : ''}`}>
          {previewing ? `预览中 · ${meta.label}` : `当前 · ${meta.label}`}
        </span>
        {!compact && (
          <span className="bp-stage-mood">
            {effect !== 'none' && intensity === 'vivid' ? meta.uiTrait : meta.mood}
          </span>
        )}
      </div>
    </div>
  );
}

// Topbar quick picker popover anchored under the topbar ambience icon button.
export function BackdropPopover({
  onOpenSettings,
  onClose,
}: {
  onOpenSettings(): void;
  onClose(): void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const savedEffect = useBackdropEffect();
  const intensity = useBackdropIntensity();
  const preview = useBackdropPreview();
  const theme = useUiTheme();
  const shownEffect = preview ?? savedEffect;

  useEffect(() => {
    const away = (e: MouseEvent) => {
      const target = e.target as Element | null;
      if (!target) return;
      if (ref.current?.contains(target)) return;
      if (target.closest('[data-testid="backdrop-toggle"]')) return;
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
      setBackdropPreview(null);
      document.removeEventListener('mousedown', away);
      window.removeEventListener('keydown', onKey, true);
    };
  }, []);

  return (
    <div
      className="backdrop-popover"
      ref={ref}
      data-testid="backdrop-popover"
      role="dialog"
      aria-label="背景氛围快捷选择"
      onMouseLeave={() => setBackdropPreview(null)}
      onBlur={(e) => {
        if (!ref.current?.contains(e.relatedTarget as Node | null)) setBackdropPreview(null);
      }}
    >
      <div className="bp-head">
        <div className="bp-head-title">
          <BackdropIcon effect={shownEffect} className="bp-head-ico" />
          <span>背景氛围</span>
        </div>
        <span className="bp-head-hint">悬停预览 · 点击应用</span>
      </div>

      <MiniWorkbenchPreview
        effect={shownEffect}
        intensity={intensity}
        theme={theme}
        active
        compact
        previewing={preview !== null && preview !== savedEffect}
      />

      <div className="bp-icon-grid" role="radiogroup" aria-label="选择背景特效">
        {BACKDROP_PRESETS.map((preset) => {
          const selected = savedEffect === preset.id;
          const hovering = preview === preset.id;
          return (
            <button
              key={preset.id}
              type="button"
              role="radio"
              aria-checked={selected}
              className={`bp-tile ${selected ? 'on' : ''} ${hovering ? 'is-hover' : ''}`}
              data-testid={`backdrop-quick-${preset.id}`}
              title={preset.desc}
              onMouseEnter={() => setBackdropPreview(preset.id)}
              onFocus={() => setBackdropPreview(preset.id)}
              onClick={() => setBackdropEffect(preset.id)}
            >
              <BackdropIcon effect={preset.id} className="bp-tile-ico" />
              <span className="bp-tile-name">{preset.shortLabel}</span>
            </button>
          );
        })}
      </div>

      <div className="bp-foot">
        <div className="bp-intensity-row">
          <span className="bp-foot-label">强度</span>
          <div className="seg bp-intensity-seg" role="radiogroup" aria-label="背景氛围强度">
            {BACKDROP_INTENSITIES.map((item) => (
              <button
                key={item.id}
                type="button"
                role="radio"
                aria-checked={intensity === item.id}
                className={`ghost seg-btn ${intensity === item.id ? 'on' : ''}`}
                data-testid={`backdrop-quick-intensity-${item.id}`}
                disabled={savedEffect === 'none'}
                title={item.desc}
                onClick={() => setBackdropIntensity(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>
        <button
          type="button"
          className="link bp-more-link"
          data-testid="backdrop-open-settings"
          onClick={() => {
            setBackdropPreview(null);
            onClose();
            onOpenSettings();
          }}
        >
          详细设置 →
        </button>
      </div>
    </div>
  );
}

// Dedicated "外观与氛围" section inside SettingsView.
export function AppearanceSettingsSection({ visible }: { visible: boolean }) {
  const uiTheme = useUiTheme();
  const savedEffect = useBackdropEffect();
  const intensity = useBackdropIntensity();
  const preview = useBackdropPreview();
  const reducedMotion = useReducedMotion();
  const [previewMode, setPreviewMode] = useState<'term' | 'stream'>('term');

  useEffect(() => {
    if (!visible) setBackdropPreview(null);
    return () => setBackdropPreview(null);
  }, [visible]);

  const shownEffect = preview ?? savedEffect;
  const isPreviewing = preview !== null && preview !== savedEffect;

  return (
    <div className="settings-group" id="sec-appearance" data-testid="appearance-settings-section">
      <div className="settings-group-head">
        <div>
          <h3>外观与氛围</h3>
          <p className="settings-group-desc">
            调整工作台暗色主题、低干扰动态背景特效与强度；悬停卡片即可在下方舞台与全屏实时预览
          </p>
        </div>
      </div>

      <div className="settings-card">
        <div className="settings-item">
          <div className="settings-item-info">
            <div className="settings-item-title">界面外观主题</div>
            <span className="settings-item-desc">
              午夜深空（Midnight）以冷青灰阶拉开卡片与层级对比；曜石黑（Obsidian）保留纯黑极简风格，终端底色与氛围色温同步联动
            </span>
          </div>
          <div className="cli-perm-seg" role="group" aria-label="界面外观主题" data-testid="setting-theme">
            <button
              type="button"
              className={`cli-perm-btn ${uiTheme === 'midnight' ? 'on is-full' : ''}`}
              aria-pressed={uiTheme === 'midnight'}
              data-testid="setting-theme-midnight"
              onClick={() => setUiTheme('midnight')}
            >午夜深空</button>
            <button
              type="button"
              className={`cli-perm-btn ${uiTheme === 'obsidian' ? 'on is-normal' : ''}`}
              aria-pressed={uiTheme === 'obsidian'}
              data-testid="setting-theme-obsidian"
              onClick={() => setUiTheme('obsidian')}
            >曜石黑</button>
          </div>
        </div>
      </div>

      <div className="settings-card ap-backdrop-card">
        <div className="settings-subcard-head">
          <div className="settings-subcard-title-row">
            <span className="settings-subcard-title">背景氛围特效</span>
            <span className="settings-inline-badge">{presetMetaOf(savedEffect).label}</span>
          </div>
          <div className="seg ap-preview-mode-seg" role="radiogroup" aria-label="预览视角">
            <button
              type="button"
              role="radio"
              aria-checked={previewMode === 'term'}
              className={`ghost seg-btn ${previewMode === 'term' ? 'on' : ''}`}
              data-testid="appearance-preview-mode-term"
              onClick={() => setPreviewMode('term')}
            >终端视角</button>
            <button
              type="button"
              role="radio"
              aria-checked={previewMode === 'stream'}
              className={`ghost seg-btn ${previewMode === 'stream' ? 'on' : ''}`}
              data-testid="appearance-preview-mode-stream"
              onClick={() => setPreviewMode('stream')}
            >对话视角</button>
          </div>
        </div>

        <div className="ap-stage-wrap">
          <MiniWorkbenchPreview
            effect={shownEffect}
            intensity={intensity}
            theme={uiTheme}
            active={visible}
            previewing={isPreviewing}
            mode={previewMode}
          />
        </div>

        <div
          className="ap-preset-grid"
          role="radiogroup"
          aria-label="背景特效列表"
          onMouseLeave={() => setBackdropPreview(null)}
        >
          {BACKDROP_PRESETS.map((preset) => {
            const selected = savedEffect === preset.id;
            const hovering = preview === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                role="radio"
                aria-checked={selected}
                className={`ap-preset-card ${selected ? 'on' : ''} ${hovering ? 'is-hover' : ''}`}
                data-testid={`setting-backdrop-${preset.id}`}
                onMouseEnter={() => setBackdropPreview(preset.id)}
                onFocus={() => setBackdropPreview(preset.id)}
                onBlur={() => setBackdropPreview(null)}
                onClick={() => setBackdropEffect(preset.id)}
              >
                <div className="ap-preset-top">
                  <span className="ap-preset-ico-wrap">
                    <BackdropIcon effect={preset.id} className="ap-preset-ico" />
                  </span>
                  <span className="ap-preset-name">{preset.label}</span>
                  <span className="ap-preset-mood">{preset.mood}</span>
                </div>
                <span className="ap-preset-desc">{preset.desc}</span>
              </button>
            );
          })}
        </div>

        <div className="settings-item ap-intensity-item">
          <div className="settings-item-info">
            <div className="settings-item-title">氛围等级（低 / 中 / 高）</div>
            <span className="settings-item-desc">
              「低」保留清晰动态背景与最低消耗；「中」强化层次并轻融界面色温；「高」开启冰霜、凝露与光棱静态材质
            </span>
          </div>
          <div className="cli-perm-seg" role="radiogroup" aria-label="氛围存在感强度" data-testid="setting-backdrop-intensity">
            {BACKDROP_INTENSITIES.map((item) => (
              <button
                key={item.id}
                type="button"
                role="radio"
                aria-checked={intensity === item.id}
                className={`cli-perm-btn ${intensity === item.id ? 'on is-full' : ''}`}
                data-testid={`setting-backdrop-intensity-${item.id}`}
                disabled={savedEffect === 'none'}
                title={item.desc}
                onClick={() => setBackdropIntensity(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        <div className="settings-card-foot ap-backdrop-foot">
          <span className="field-hint">
            {reducedMotion
              ? '检测到系统已开启「减弱动态效果」：当前以低耗静态氛围与静态材质呈现，不运行持续动画。'
              : '界面材质采用纯静态光影渲染（零持续重绘）；窗口切至后台时自动降帧或暂停以节省资源。'}
          </span>
        </div>
      </div>
    </div>
  );
}
