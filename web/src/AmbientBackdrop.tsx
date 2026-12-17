import { memo, useEffect, useRef, useState } from 'react';
import {
  acquireBackdropOverlay,
  BACKDROP_INTENSITIES,
  BACKDROP_PRESETS,
  presetMetaOf,
  setBackdropEffect,
  setBackdropIntensity,
  setBackdropPreview,
  useBackdropEffect,
  useBackdropIntensity,
  useBackdropOverlayOpen,
  useBackdropPopoverOpen,
  useBackdropPreview,
  type BackdropEffect,
  type BackdropIntensity,
} from './backdrop.ts';
import {
  BackdropEngine,
  collectUiLedges,
  quantizeFpsToRefresh,
  remainingFrameDelayMs,
  type BackdropVariant,
} from './backdropEngine.ts';
import {
  ambientSoundscape,
  audioMetaOf,
  setBackdropAudioEnabled,
  setBackdropAudioVolume,
  useBackdropAudioEnabled,
  useBackdropAudioVolume,
} from './ambientAudio.ts';
import { setUiTheme, useUiTheme, type UiTheme } from './theme.ts';
import { refreshAllTerminalCanvases } from './terms.ts';
import { setComposerScenePreview } from './composerScene.ts';
import { ComposerSceneQuickStrip, ComposerSceneSettingsCard } from './composerScenes/ComposerSceneSettings.tsx';

// Lazily probed display refresh rate (Hz) so target FPS quantizes cleanly to integer divisors (e.g. 144Hz -> 28.8/24/18/12).
// Strictly bounded (<= 20 frames) and cancellable when the last animated canvas unmounts so disabled backdrops never retain rAFs.
let detectedDisplayHz = 60;
let refreshProbeDone = false;
let refreshProbeRaf = 0;
let activeAnimatedCanvases = 0;
const STANDARD_REFRESH_RATES = [30, 60, 75, 90, 120, 144, 165, 180, 240, 360];

function acquireDisplayHzProbe(): () => void {
  activeAnimatedCanvases++;
  if (!refreshProbeDone && !refreshProbeRaf && typeof window !== 'undefined' && typeof requestAnimationFrame === 'function') {
    const deltas: number[] = [];
    let prev = 0;
    let attempts = 0;
    const sample = (ts: number) => {
      refreshProbeRaf = 0;
      if (activeAnimatedCanvases <= 0) return;
      attempts++;
      if (prev > 0) {
        const dt = ts - prev;
        if (dt >= 2 && dt <= 40) deltas.push(dt);
      }
      prev = ts;
      if (deltas.length < 7 && attempts < 20) {
        refreshProbeRaf = requestAnimationFrame(sample);
        return;
      }
      refreshProbeDone = true;
      if (deltas.length >= 3) {
        deltas.sort((a, b) => a - b);
        const medianDt = deltas[Math.floor(deltas.length / 2)];
        if (medianDt > 0) {
          const rawHz = 1000 / medianDt;
          let snapped = Math.round(rawHz);
          for (const std of STANDARD_REFRESH_RATES) {
            if (Math.abs(rawHz - std) / std <= 0.06) {
              snapped = std;
              break;
            }
          }
          if (snapped >= 30 && snapped <= 360) detectedDisplayHz = snapped;
        }
      }
    };
    refreshProbeRaf = requestAnimationFrame(sample);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeAnimatedCanvases = Math.max(0, activeAnimatedCanvases - 1);
    if (activeAnimatedCanvases === 0 && refreshProbeRaf) {
      cancelAnimationFrame(refreshProbeRaf);
      refreshProbeRaf = 0;
    }
  };
}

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
    case 'embers':
      return (
        <svg className={cls} viewBox="0 0 16 16" aria-hidden="true">
          <path d="M8.4 13.6c2.2-.2 3.6-1.9 3.6-4.1 0-1.9-1.1-3.4-2.5-4.8-.1 1.3-.7 2.1-1.5 2.5.1-1.8-.6-3.3-2-4.6-.1 1.8-2 3.1-2 5.9 0 2.9 1.9 5.3 4.4 5.1Z" />
          <circle cx="12.6" cy="3.6" r="0.85" fill="currentColor" stroke="none" />
          <circle cx="4.2" cy="3.2" r="0.65" fill="currentColor" stroke="none" opacity="0.72" />
        </svg>
      );
    case 'abyss':
      return (
        <svg className={cls} viewBox="0 0 16 16" aria-hidden="true">
          <path d="M2.2 5.2c1.6-1.2 3.1-1.2 4.7 0s3.1 1.2 4.7 0c.7-.5 1.4-.8 2.2-.8" />
          <path d="M2.2 8.6c1.6-1.2 3.1-1.2 4.7 0s3.1 1.2 4.7 0c.7-.5 1.4-.8 2.2-.8" opacity="0.65" />
          <circle cx="5.4" cy="12.2" r="1.2" opacity="0.85" />
          <circle cx="10.8" cy="11.4" r="0.85" fill="currentColor" stroke="none" opacity="0.75" />
        </svg>
      );
    case 'rain':
      return (
        <svg className={cls} viewBox="0 0 16 16" aria-hidden="true">
          <path d="M5.2 2.6 3.9 7.2M9.2 2.3 7.6 8.1M12.5 3.3 11.2 7.8" />
          <path d="M8.8 10.1c.9 1.1 1.4 1.8 1.4 2.5a1.4 1.4 0 1 1-2.8 0c0-.7.5-1.4 1.4-2.5Z" />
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
  paused?: boolean;
  className?: string;
  testId?: string;
}

export function BackdropCanvas({
  effect,
  intensity,
  theme,
  variant,
  active = true,
  paused = false,
  className,
  testId,
}: BackdropCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const engineRef = useRef<BackdropEngine | null>(null);
  const sizeRef = useRef<{ cssW: number; cssH: number; scale: number; backingW: number; backingH: number }>({
    cssW: 0,
    cssH: 0,
    scale: 0,
    backingW: 0,
    backingH: 0,
  });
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

    const needsLedges =
      active &&
      intensity !== 'subtle' &&
      (effect === 'snow' || effect === 'rain');

    let stopped = false;
    let ledgeRaf = 0;
    let rafId = 0;
    let timerId = 0;
    let lastTs = 0;
    let frames = 0;
    let windowFocused = typeof document === 'undefined' ? true : document.hasFocus();
    let interactUntil = 0;
    let freezeUntil = 0;
    let dragFrozen = false;
    let interactResumeTimer = 0;

    const renderOnce = () => {
      const s = sizeRef.current.scale || 1;
      ctx.setTransform(s, 0, 0, s, 0, 0);
      engine.render(ctx);
      frames++;
      if (frames <= 4 || frames % 16 === 0) canvas.dataset.frames = String(frames);
    };

    const syncLedgesNow = (renderIfChanged = false) => {
      let changed = false;
      if (!needsLedges) {
        changed = engine.setLedges([]);
      } else if (variant === 'preview') {
        const { cssW, cssH } = sizeRef.current;
        changed = engine.setLedges([
          { left: cssW * 0.31, right: cssW * 0.96, y: cssH * 0.08 },
          { left: cssW * 0.03, right: cssW * 0.28, y: cssH * 0.32 },
        ]);
      } else {
        changed = engine.setLedges(collectUiLedges());
      }
      if (changed && renderIfChanged && active && effect !== 'none' && !dragFrozen) {
        renderOnce();
      }
    };

    const scheduleLedgeSync = () => {
      if (!needsLedges || ledgeRaf || stopped) return;
      ledgeRaf = requestAnimationFrame(() => {
        ledgeRaf = 0;
        if (!stopped && !dragFrozen && document.visibilityState !== 'hidden') syncLedgesNow(true);
      });
    };

    const syncSize = (renderOnChange: boolean) => {
      const rect = variant === 'fullscreen'
        ? { width: window.innerWidth, height: window.innerHeight }
        : canvas.getBoundingClientRect();
      const nextW = Math.max(1, Math.round(rect.width));
      const nextH = Math.max(1, Math.round(rect.height));
      const nextScale = engine.recommendedDpr(window.devicePixelRatio || 1, nextW, nextH);
      const nextBackingW = Math.max(1, Math.round(nextW * nextScale));
      const nextBackingH = Math.max(1, Math.round(nextH * nextScale));
      const cur = sizeRef.current;
      const backingChanged = nextBackingW !== cur.backingW || nextBackingH !== cur.backingH || canvas.width !== nextBackingW || canvas.height !== nextBackingH;
      const cssChanged = nextW !== cur.cssW || nextH !== cur.cssH || nextScale !== cur.scale;

      if (backingChanged) {
        canvas.width = nextBackingW;
        canvas.height = nextBackingH;
      }
      cur.cssW = nextW;
      cur.cssH = nextH;
      cur.scale = nextScale;
      cur.backingW = nextBackingW;
      cur.backingH = nextBackingH;

      ctx.setTransform(nextScale, 0, 0, nextScale, 0, 0);
      engine.resize(nextW, nextH);
      if (renderOnChange && (backingChanged || cssChanged) && active && effect !== 'none') {
        engine.render(ctx);
      }
    };

    syncSize(false);
    if (needsLedges) {
      if (variant === 'preview') syncLedgesNow(false);
      else scheduleLedgeSync();
    } else {
      engine.setLedges([]);
    }

    if (!active || effect === 'none') {
      ctx.clearRect(0, 0, sizeRef.current.cssW, sizeRef.current.cssH);
      canvas.dataset.running = 'false';
      return () => {
        stopped = true;
        if (ledgeRaf) cancelAnimationFrame(ledgeRaf);
      };
    }

    // Draw frame 1 synchronously once so screenshots & first paint never flash blank.
    renderOnce();

    const shouldAnimate = !paused && !reducedMotion && document.visibilityState !== 'hidden';
    canvas.dataset.running = shouldAnimate ? 'true' : 'false';
    const releaseHzProbe = shouldAnimate ? acquireDisplayHzProbe() : null;

    const effectiveFps = (nowMs: number) => {
      if (paused) return 0;
      const baseFps = engine.recommendedFps();
      if (baseFps <= 0) return 0;
      let target = baseFps;
      if (variant === 'fullscreen') {
        if (dragFrozen || nowMs < freezeUntil) return 0;
        if (!windowFocused) target = Math.min(8, target);
        else if (nowMs < interactUntil) target = Math.min(10, target);
      }
      return quantizeFpsToRefresh(target, detectedDisplayHz);
    };

    const scheduleAfter = (delayMs: number) => {
      if (stopped || paused || reducedMotion || document.visibilityState === 'hidden') return;
      if (!Number.isFinite(delayMs)) return;
      const frameMs = 1000 / Math.max(30, detectedDisplayHz);
      // Sleep off the rAF loop with a single timer when the next deadline is more than ~1.35 display frames away.
      if (delayMs > frameMs * 1.35) {
        const waitMs = Math.max(4, Math.floor(delayMs - frameMs * 0.7));
        timerId = window.setTimeout(() => {
          timerId = 0;
          if (!stopped && !rafId) rafId = requestAnimationFrame(tick);
        }, waitMs);
      } else {
        rafId = requestAnimationFrame(tick);
      }
    };

    const tick = (ts: number) => {
      rafId = 0;
      if (stopped || paused || document.visibilityState === 'hidden') {
        lastTs = 0;
        canvas.dataset.running = 'false';
        return;
      }
      const fps = effectiveFps(ts);
      if (fps <= 0) {
        // Frozen during drag/resize: if bounded by freezeUntil, guarantee wakeup once freeze expires.
        lastTs = 0;
        if (!dragFrozen && freezeUntil > ts) {
          kickAfterIdle(Math.ceil(freezeUntil - ts) + 8);
        }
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
      const s = sizeRef.current.scale || 1;
      ctx.setTransform(s, 0, 0, s, 0, 0);
      engine.render(ctx);
      frames++;
      if (frames <= 4 || frames % 16 === 0) canvas.dataset.frames = String(frames);
      const nextFps = effectiveFps(ts);
      if (nextFps > 0) scheduleAfter(1000 / nextFps);
    };

    const start = () => {
      if (stopped || paused || reducedMotion || document.visibilityState === 'hidden' || rafId || timerId) return;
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

    const kickAfterIdle = (delayMs: number) => {
      if (interactResumeTimer) clearTimeout(interactResumeTimer);
      interactResumeTimer = window.setTimeout(() => {
        interactResumeTimer = 0;
        if (!stopped && !paused && !reducedMotion && document.visibilityState !== 'hidden' && !rafId && !timerId) {
          lastTs = 0;
          rafId = requestAnimationFrame(tick);
        }
      }, delayMs);
    };

    const onUserInteraction = () => {
      interactUntil = performance.now() + 240;
    };

    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (target?.closest?.('.side-resizer, .inspect-resizer')) {
        dragFrozen = true;
        return;
      }
      interactUntil = performance.now() + 240;
    };

    const onPointerUp = () => {
      if (!dragFrozen) return;
      dragFrozen = false;
      freezeUntil = performance.now() + 180;
      scheduleLedgeSync();
      kickAfterIdle(190);
    };

    const onVisibility = () => {
      if (document.visibilityState === 'hidden') stop();
      else {
        syncSize(true);
        scheduleLedgeSync();
        start();
      }
    };

    let resizeCommitTimer = 0;

    const onBlur = () => {
      windowFocused = false;
      if (dragFrozen) {
        dragFrozen = false;
        scheduleLedgeSync();
        kickAfterIdle(60);
      }
    };
    const onFocus = () => {
      const wasBlurred = !windowFocused;
      windowFocused = true;
      if (dragFrozen) {
        dragFrozen = false;
        scheduleLedgeSync();
        kickAfterIdle(60);
        return;
      }
      if (wasBlurred && timerId) {
        clearTimeout(timerId);
        timerId = 0;
        if (!stopped && !paused && !rafId && !reducedMotion && document.visibilityState !== 'hidden') {
          rafId = requestAnimationFrame(tick);
        }
      }
    };

    const onResize = () => {
      if (variant === 'fullscreen') {
        // Freeze animation and defer canvas reallocation/scene rebuild until window resize settles.
        freezeUntil = performance.now() + 200;
        if (resizeCommitTimer) clearTimeout(resizeCommitTimer);
        resizeCommitTimer = window.setTimeout(() => {
          resizeCommitTimer = 0;
          freezeUntil = 0;
          if (stopped || document.visibilityState === 'hidden') return;
          syncSize(true);
          scheduleLedgeSync();
          if (!paused && !reducedMotion && !rafId && !timerId) {
            lastTs = 0;
            rafId = requestAnimationFrame(tick);
          }
        }, 180);
        return;
      }
      syncSize(true);
      scheduleLedgeSync();
    };

    let ro: ResizeObserver | null = null;
    let layoutMo: MutationObserver | null = null;
    let pointerLastTs = 0;
    let pointerLastX = 0;
    let pointerLastY = 0;
    const trackSnowPointer = variant === 'fullscreen' && effect === 'snow' && !reducedMotion;
    const onPointerMove = (e: PointerEvent) => {
      const now = performance.now();
      if (now - pointerLastTs < 34) return;
      const dtSec = pointerLastTs > 0 ? Math.max(0.016, (now - pointerLastTs) / 1000) : 0.034;
      const vx = pointerLastTs > 0 ? (e.clientX - pointerLastX) / dtSec : 0;
      const vy = pointerLastTs > 0 ? (e.clientY - pointerLastY) / dtSec : 0;
      pointerLastTs = now;
      pointerLastX = e.clientX;
      pointerLastY = e.clientY;
      engine.setPointer(e.clientX, e.clientY, vx, vy, true);
    };
    const onPointerLeave = () => {
      pointerLastTs = 0;
      engine.setPointer(0, 0, 0, 0, false);
    };

    if (variant === 'fullscreen') {
      engine.setSoundEventListener((ev) => ambientSoundscape.handleEvent(ev));
    } else {
      engine.setSoundEventListener(null);
    }

    if (variant === 'preview' && typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(onResize);
      ro.observe(canvas);
    } else {
      window.addEventListener('resize', onResize, { passive: true });
      window.addEventListener('blur', onBlur);
      window.addEventListener('focus', onFocus);
      // Passive user-initiated input listeners yield GPU/main-thread budget during scrolling/typing without freezing on programmatic stream auto-scroll.
      window.addEventListener('wheel', onUserInteraction, { passive: true, capture: true });
      window.addEventListener('touchmove', onUserInteraction, { passive: true, capture: true });
      window.addEventListener('keydown', onUserInteraction, { passive: true, capture: true });
      window.addEventListener('pointerdown', onPointerDown, { passive: true, capture: true });
      window.addEventListener('pointerup', onPointerUp, { passive: true, capture: true });
      window.addEventListener('pointercancel', onPointerUp, { passive: true, capture: true });
      if (trackSnowPointer) {
        window.addEventListener('pointermove', onPointerMove, { passive: true });
        document.addEventListener('pointerleave', onPointerLeave, { passive: true });
      }
      if (needsLedges && typeof ResizeObserver !== 'undefined') {
        ro = new ResizeObserver(() => {
          if (!dragFrozen) scheduleLedgeSync();
        });
        for (const el of document.querySelectorAll('.topbar, .main')) ro.observe(el);
      }
      if (needsLedges && typeof MutationObserver !== 'undefined') {
        const mainEl = document.querySelector('.main');
        if (mainEl) {
          layoutMo = new MutationObserver(() => {
            if (!dragFrozen) scheduleLedgeSync();
          });
          // Observe only top-level layout/visibility transitions on .main (never subtree terminal/stream mutations).
          layoutMo.observe(mainEl, { childList: true, attributes: true, attributeFilter: ['hidden', 'class', 'style'] });
        }
      }
    }
    document.addEventListener('visibilitychange', onVisibility);

    if (shouldAnimate) start();

    return () => {
      stopped = true;
      stop();
      releaseHzProbe?.();
      engine.setSoundEventListener(null);
      engine.setPointer(0, 0, 0, 0, false);
      if (ledgeRaf) cancelAnimationFrame(ledgeRaf);
      if (interactResumeTimer) clearTimeout(interactResumeTimer);
      if (resizeCommitTimer) clearTimeout(resizeCommitTimer);
      ro?.disconnect();
      layoutMo?.disconnect();
      window.removeEventListener('resize', onResize);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('wheel', onUserInteraction, true);
      window.removeEventListener('touchmove', onUserInteraction, true);
      window.removeEventListener('keydown', onUserInteraction, true);
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('pointerup', onPointerUp, true);
      window.removeEventListener('pointercancel', onPointerUp, true);
      if (trackSnowPointer) {
        window.removeEventListener('pointermove', onPointerMove);
        document.removeEventListener('pointerleave', onPointerLeave);
      }
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [effect, intensity, theme, variant, active, paused, reducedMotion]);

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
  const savedEffect = useBackdropEffect();
  const preview = useBackdropPreview();
  const intensity = useBackdropIntensity();
  const audioEnabled = useBackdropAudioEnabled();
  const overlayOpen = useBackdropOverlayOpen();
  const theme = useUiTheme();

  // Keep optional procedural ambient soundscape synced with committed effect, intensity, and tab visibility.
  // Do NOT stop on dependency updates (which would tear down a bed already started synchronously inside a click handler);
  // switching to 'none' or muting stops via sync(), and unmount stops cleanly via the dedicated unmount effect below.
  useEffect(() => {
    const syncAudio = () => {
      const visible = typeof document === 'undefined' ? true : document.visibilityState !== 'hidden';
      ambientSoundscape.sync(savedEffect, intensity, audioEnabled, visible);
    };
    syncAudio();
    document.addEventListener('visibilitychange', syncAudio);
    return () => {
      document.removeEventListener('visibilitychange', syncAudio);
    };
  }, [savedEffect, intensity, audioEnabled]);

  useEffect(() => () => {
    ambientSoundscape.stop();
  }, []);

  // Debounce hover preview dwell (~180ms) before switching the fullscreen canvas so rapid pointer sweeps never churn textures.
  const [debouncedPreview, setDebouncedPreview] = useState<BackdropEffect | null>(preview);
  useEffect(() => {
    if (preview === null) {
      setDebouncedPreview(null);
      return;
    }
    const timer = window.setTimeout(() => setDebouncedPreview(preview), 180);
    return () => clearTimeout(timer);
  }, [preview]);

  const canvasEffect = debouncedPreview ?? savedEffect;
  // Keep static atmospheric edge frame bound strictly to the committed effect so hover never mounts/unmounts layers.
  const hasFrame = savedEffect !== 'none' && intensity !== 'subtle';
  const prevStateRef = useRef<{ canvasEffect: BackdropEffect; hasFrame: boolean }>({ canvasEffect, hasFrame });
  const flushRafRef = useRef<number>(0);

  useEffect(() => {
    const prev = prevStateRef.current;
    prevStateRef.current = { canvasEffect, hasFrame };
    // Clear any stale DirectComposition frame left on top of WebView2 xterm WebGL2 canvases whenever an overlay layer unmounts.
    // Keep any queued flush alive across subsequent rapid preset/tier switches until it executes or this component unmounts.
    if (((prev.canvasEffect !== 'none' && canvasEffect === 'none') || (prev.hasFrame && !hasFrame)) && !flushRafRef.current) {
      flushRafRef.current = requestAnimationFrame(() => {
        flushRafRef.current = 0;
        refreshAllTerminalCanvases();
      });
    }
  }, [canvasEffect, hasFrame]);

  useEffect(() => () => {
    if (flushRafRef.current) {
      cancelAnimationFrame(flushRafRef.current);
      flushRafRef.current = 0;
    }
  }, []);

  if (canvasEffect === 'none' && !hasFrame) return null;

  return (
    <>
      {hasFrame && (
        <div
          className="ambient-frame"
          data-testid="ambient-frame"
          data-effect={savedEffect}
          data-intensity={intensity}
          aria-hidden="true"
        >
          <span className="af-tl" />
          <span className="af-tr" />
          <span className="af-bl" />
          <span className="af-br" />
          <span className="af-top" />
          <span className="af-bottom" />
          <span className="af-rim-t" />
          <span className="af-rim-b" />
          <span className="af-rim-l" />
          <span className="af-rim-r" />
        </div>
      )}
      {canvasEffect !== 'none' && (
        <BackdropCanvas
          effect={canvasEffect}
          intensity={intensity}
          theme={theme}
          variant="fullscreen"
          active
          paused={overlayOpen}
          className="ambient-backdrop"
          testId="ambient-backdrop"
        />
      )}
    </>
  );
});

// Compact mini-workbench preview used inside both the topbar popover and the Settings Appearance tab.
function MiniWorkbenchPreview({
  effect,
  intensity,
  theme,
  active,
  paused = false,
  compact = false,
  previewing = false,
  mode = 'term',
}: {
  effect: BackdropEffect;
  intensity: BackdropIntensity;
  theme: UiTheme;
  active: boolean;
  paused?: boolean;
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
          paused={paused}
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
  const audioEnabled = useBackdropAudioEnabled();
  const audioVolume = useBackdropAudioVolume();
  const preview = useBackdropPreview();
  const theme = useUiTheme();
  const shownEffect = preview ?? savedEffect;
  const audioMeta = audioMetaOf(savedEffect);

  useEffect(() => acquireBackdropOverlay(true), []);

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
      setComposerScenePreview(null);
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
      onMouseLeave={() => {
        setBackdropPreview(null);
        setComposerScenePreview(null);
      }}
      onBlur={(e) => {
        if (!ref.current?.contains(e.relatedTarget as Node | null)) {
          setBackdropPreview(null);
          setComposerScenePreview(null);
        }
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
              onClick={() => {
                setBackdropEffect(preset.id);
                if (audioEnabled) {
                  ambientSoundscape.sync(preset.id, intensity, true, document.visibilityState !== 'hidden');
                }
              }}
            >
              <BackdropIcon effect={preset.id} className="bp-tile-ico" />
              <span className="bp-tile-name">{preset.shortLabel}</span>
            </button>
          );
        })}
      </div>

      {audioMeta && (
        <div className="bp-audio-row" data-testid="backdrop-quick-audio" data-audio-effect={savedEffect}>
          <button
            type="button"
            className={`ghost bp-audio-toggle ${audioEnabled ? 'on' : ''}`}
            aria-pressed={audioEnabled}
            data-testid="backdrop-quick-audio-toggle"
            title={audioMeta.tooltip}
            onClick={() => {
              const next = !audioEnabled;
              setBackdropAudioEnabled(next);
              ambientSoundscape.sync(savedEffect, intensity, next, document.visibilityState !== 'hidden');
            }}
          >
            <svg className="bp-audio-ico" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M2.5 6.2h2.6l3.4-2.8v9.2L5.1 9.8H2.5z" />
              {audioEnabled ? (
                <>
                  <path d="M10.8 5.6a3.4 3.4 0 0 1 0 4.8" />
                  <path d="M12.6 3.8a5.8 5.8 0 0 1 0 8.4" opacity="0.65" />
                </>
              ) : (
                <path d="M10.6 5.6 14 10.4M14 5.6 10.6 10.4" />
              )}
            </svg>
            <span>{audioMeta.label}</span>
          </button>
          <input
            type="range"
            className="bp-audio-slider"
            min={0.05}
            max={1}
            step={0.05}
            value={audioVolume}
            disabled={!audioEnabled}
            aria-label={`${audioMeta.label}音量`}
            data-testid="backdrop-quick-audio-volume"
            onChange={(e) => setBackdropAudioVolume(Number(e.target.value))}
          />
        </div>
      )}

      <ComposerSceneQuickStrip />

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
            setComposerScenePreview(null);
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
  const audioEnabled = useBackdropAudioEnabled();
  const audioVolume = useBackdropAudioVolume();
  const preview = useBackdropPreview();
  const popoverOpen = useBackdropPopoverOpen();
  const reducedMotion = useReducedMotion();
  const [previewMode, setPreviewMode] = useState<'term' | 'stream'>('term');

  useEffect(() => {
    if (!visible) setBackdropPreview(null);
    return () => setBackdropPreview(null);
  }, [visible]);

  useEffect(() => (visible ? acquireBackdropOverlay() : undefined), [visible]);

  const shownEffect = preview ?? savedEffect;
  const isPreviewing = preview !== null && preview !== savedEffect;
  const audioMeta = audioMetaOf(savedEffect);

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
            paused={popoverOpen}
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
                onClick={() => {
                setBackdropEffect(preset.id);
                if (audioEnabled) {
                  ambientSoundscape.sync(preset.id, intensity, true, document.visibilityState !== 'hidden');
                }
              }}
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

        <div className="settings-item ap-intensity-item">
          <div className="settings-item-info">
            <div className="settings-item-title">
              {audioMeta ? `氛围声景（${audioMeta.label}）` : '背景氛围声景'}
            </div>
            <span className="settings-item-desc">
              {audioMeta
                ? `纯本地 Web Audio 程序化合成：${audioMeta.desc}（默认静音，窗口切至后台自动淡出）`
                : '纯本地 Web Audio 程序化合成，为细雨、落雪、余烬、深海、流星提供专属环境白噪与动态事件联动（选择任意氛围后可开启，窗口切至后台自动淡出）'}
            </span>
          </div>
          <div className="ap-audio-controls" data-testid="setting-backdrop-audio" data-audio-effect={savedEffect}>
            <button
              type="button"
              className={`cli-perm-btn ${audioEnabled ? 'on is-full' : ''}`}
              aria-pressed={audioEnabled}
              disabled={savedEffect === 'none'}
              data-testid="setting-backdrop-audio-toggle"
              onClick={() => {
              const next = !audioEnabled;
              setBackdropAudioEnabled(next);
              ambientSoundscape.sync(savedEffect, intensity, next, document.visibilityState !== 'hidden');
            }}
            >
              {audioEnabled ? '已开启' : '已静音'}
            </button>
            <input
              type="range"
              className="bp-audio-slider ap-audio-slider"
              min={0.05}
              max={1}
              step={0.05}
              value={audioVolume}
              disabled={savedEffect === 'none' || !audioEnabled}
              aria-label={audioMeta ? `${audioMeta.label}音量` : '背景氛围声景音量'}
              data-testid="setting-backdrop-audio-volume"
              onChange={(e) => setBackdropAudioVolume(Number(e.target.value))}
            />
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

      <ComposerSceneSettingsCard visible={visible} />
    </div>
  );
}
