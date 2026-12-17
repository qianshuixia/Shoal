/*
 * Shoal React-controlled adapter for Antigravity Lantern Fair (MIT License).
 * Original artwork & sprite renderer: Copyright (c) 2026 Games55k
 */

import {
  computeLanternTablet,
  decideGarlandTransition,
  type ComposerSceneState,
  type GarlandSyncState,
} from '../composerScene.ts';
import type { UiTheme } from '../theme.ts';
import {
  createGarland,
  createProcession,
  createWalkers,
  getSprites,
  type LanternConfig,
} from './lanternFairCore.js';
import type { ComposerSceneInstance, ComposerSceneMountOptions } from './types.ts';

function createLayer<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  parent: HTMLElement,
  name: string,
  tag: K,
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  node.className = `cs-lf-${name}`;
  parent.appendChild(node);
  return node;
}

export function mountLanternFairScene(
  card: HTMLElement,
  stage: HTMLElement,
  frieze: HTMLElement,
  opts: ComposerSceneMountOptions,
): ComposerSceneInstance {
  const doc = card.ownerDocument;
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const config: LanternConfig = {
    enabled: true,
    targetFps: opts.targetFps ?? 30,
    sparksEnabled: true,
    fireworksEnabled: true,
    contextMeterEnabled: true,
    cacheGlowEnabled: true,
  };
  const sprites = getSprites(doc);

  // Initialize React-owned stage & frieze host containers cleanly
  stage.replaceChildren();
  frieze.replaceChildren();
  stage.dataset.state = 'idle';
  stage.dataset.theme = opts.theme;
  stage.removeAttribute('data-busy');
  stage.removeAttribute('data-filled');
  frieze.removeAttribute('data-obstructed');

  const painting = createLayer(doc, stage, 'painting', 'div');
  createLayer(doc, painting, 'sky', 'div');
  createLayer(doc, painting, 'eaves', 'div');
  const stall = createLayer(doc, painting, 'market', 'div');
  const sparksCanvas = createLayer(doc, painting, 'sparks', 'canvas');
  createLayer(doc, stage, 'rail', 'div');

  const parade = createLayer(doc, frieze, 'parade', 'div');
  const tablet = createLayer(doc, parade, 'tablet', 'div');
  const daysSpan = createLayer(doc, tablet, 'days', 'div');
  const garden = createLayer(doc, frieze, 'garden', 'div');
  const passage = createLayer(doc, frieze, 'passage', 'canvas');

  const garlandCanvas = createLayer(doc, garden, 'garland', 'canvas');
  const walkersCanvas = createLayer(doc, garden, 'walkers', 'canvas');
  const visitorsCanvas = createLayer(doc, parade, 'visitors', 'canvas');
  const embersCanvas = createLayer(doc, parade, 'embers', 'canvas');

  const garland = createGarland(garlandCanvas, motion, config, sprites);
  const walkers = createWalkers(walkersCanvas, visitorsCanvas, passage, motion, sprites);
  const scene = createProcession(sparksCanvas, motion, embersCanvas, garland, walkers, sprites);

  let lastTabletDay = -1;
  function syncTablet() {
    const info = computeLanternTablet(Date.now());
    if (info.bjDay === lastTabletDay) return;
    lastTabletDay = info.bjDay;
    daysSpan.dataset.value = info.label;
    tablet.toggleAttribute('data-counting', info.counting);
  }
  syncTablet();

  let destroyed = false;
  let lastDims = '';
  let completeTimer: number | null = null;
  let lastCompleteSeq = -1;
  let garlandState: GarlandSyncState = {
    lastPct: -1,
    lastCompactSeq: -1,
    recentCompactUntil: 0,
  };
  let lastActivity: ComposerSceneState['activity'] = 'idle';
  let currentVisualState: 'idle' | 'sending' | 'thinking' | 'complete' = 'idle';

  function garlandFits(): boolean {
    if (opts.preview) return true;
    const gardenRect = garden.getBoundingClientRect();
    const scale = gardenRect.width / 256;
    if (!scale) return false;
    const rightEdge = gardenRect.right + scale * 44;
    if (rightEdge > doc.documentElement.clientWidth - 2) return false;
    for (let el = card.parentElement; el; el = el.parentElement) {
      const style = getComputedStyle(el);
      if (style.overflowX !== 'visible' && rightEdge > el.getBoundingClientRect().right + 2) {
        return false;
      }
    }
    return true;
  }

  function applyVisualState(next: 'idle' | 'sending' | 'thinking' | 'complete') {
    currentVisualState = next;
    stage.dataset.state = next;
    stage.toggleAttribute('data-busy', next === 'thinking');
    scene.update(next, config);
  }

  function fit() {
    if (destroyed) return;
    const w = card.clientWidth;
    const h = card.clientHeight;
    if (!w || !h) return;

    const bar = card.querySelector('.sv-composer-bar') as HTMLElement | null;
    const cut = bar ? Math.max(46, Math.round(bar.offsetTop)) : Math.max(46, Math.round(h - 42));
    const width = Math.min(w, 600);
    const height = Math.min(cut, Math.max(58, Math.min(82, Math.round(width * 0.14))));
    const marketWidth = Math.round((height * 1659) / 382);
    const key = `${w}/${h}/${cut}/${window.devicePixelRatio}`;
    if (key !== lastDims) {
      lastDims = key;
      stage.style.setProperty('--cs-lf-cut', `${cut}px`);
      painting.style.width = `${width}px`;
      painting.style.height = `${height}px`;
      stall.style.width = `${marketWidth}px`;
      stage.toggleAttribute('data-small', width < 295);
      stage.toggleAttribute('data-tall', cut > height);
      scene.resize(width, height, marketWidth);
    }

    const obstructed = frieze.hasAttribute('data-obstructed');
    const fits = garlandFits();
    garland.place(!obstructed && fits, !fits);
  }

  // Observe both composer card and outer pane container so split-pane / sidebar resizes
  // also re-evaluate garlandFits even when composer stays capped at max-width: 54rem.
  const ro = new ResizeObserver(() => fit());
  ro.observe(card);
  const paneHost = (card.closest('.stream-view') ?? card.parentElement) as HTMLElement | null;
  if (paneHost && paneHost !== card) ro.observe(paneHost);
  window.addEventListener('resize', fit);
  fit();

  return {
    setTheme(theme: UiTheme) {
      if (destroyed) return;
      stage.dataset.theme = theme;
    },

    resize() {
      fit();
    },

    syncState(state: ComposerSceneState) {
      if (destroyed) return;
      syncTablet();

      const obstructed = Boolean(state.obstructed);
      const wasObstructed = frieze.hasAttribute('data-obstructed');
      frieze.toggleAttribute('data-obstructed', obstructed);
      parade.toggleAttribute('data-obstructed', obstructed);
      garden.toggleAttribute('data-obstructed', obstructed);
      passage.toggleAttribute('data-obstructed', obstructed);
      if (wasObstructed && !obstructed) scene.reveal();

      const fits = garlandFits();
      garland.place(!obstructed && fits, !fits);

      stage.toggleAttribute('data-filled', Boolean(state.typingDense));

      // Context meter (garland firecracker strand) with bidirectional compaction deduplication
      const decision = decideGarlandTransition(garlandState, {
        pct: state.usedPercent,
        compactSeq: state.compactSeq,
        nowMs: performance.now(),
        preview: opts.preview,
      });
      garlandState = decision.next;
      if (decision.update) {
        garland.update(decision.update.pct, decision.update.reset, decision.update.burn);
      }

      // Celebration on clean turn completion
      const completed = lastCompleteSeq >= 0 && state.completeSeq > lastCompleteSeq;
      lastCompleteSeq = state.completeSeq;

      const mappedActivity: 'idle' | 'sending' | 'thinking' =
        state.activity === 'idle'
          ? 'idle'
          : state.activity === 'sending'
            ? 'sending'
            : 'thinking';

      if (completed) {
        if (completeTimer !== null) {
          window.clearTimeout(completeTimer);
          completeTimer = null;
        }
        scene.burst();
        if (state.cacheHitRate !== null && state.cacheHitRate >= 0.7 && !motion.matches) {
          stall.animate(
            [{ filter: 'brightness(1.48)' }, { filter: 'brightness(1)' }],
            { duration: 950, easing: 'ease-out' },
          );
        }
        if (mappedActivity === 'idle') {
          applyVisualState('complete');
          completeTimer = window.setTimeout(() => {
            completeTimer = null;
            if (!destroyed && currentVisualState === 'complete') {
              applyVisualState('idle');
            }
          }, 1250);
        }
      } else if (mappedActivity !== lastActivity || (mappedActivity !== 'idle' && currentVisualState === 'complete')) {
        if (completeTimer !== null) {
          window.clearTimeout(completeTimer);
          completeTimer = null;
        }
        applyVisualState(mappedActivity);
      }

      lastActivity = state.activity;
    },

    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (completeTimer !== null) {
        window.clearTimeout(completeTimer);
        completeTimer = null;
      }
      ro.disconnect();
      window.removeEventListener('resize', fit);
      // scene.destroy() cleanly destroys garland and walkers as well
      scene.destroy();
      stage.replaceChildren();
      frieze.replaceChildren();
      stage.removeAttribute('data-state');
      stage.removeAttribute('data-theme');
      stage.removeAttribute('data-busy');
      stage.removeAttribute('data-filled');
      frieze.removeAttribute('data-obstructed');
    },
  };
}
