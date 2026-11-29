import { useLayoutEffect, useRef } from 'react';
import type { RefObject } from 'react';

const MIRROR_STYLE_PROPS = [
  'fontFamily',
  'fontSize',
  'fontStyle',
  'fontVariant',
  'fontWeight',
  'letterSpacing',
  'lineHeight',
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
  'borderTopWidth',
  'borderRightWidth',
  'borderBottomWidth',
  'borderLeftWidth',
  'borderTopStyle',
  'borderRightStyle',
  'borderBottomStyle',
  'borderLeftStyle',
  'textIndent',
  'textTransform',
  'textRendering',
  'tabSize',
  'whiteSpace',
  'wordBreak',
  'overflowWrap',
  'wordSpacing',
  'direction',
] as const;

let mirrorEl: HTMLTextAreaElement | null = null;
let activeMirrorUsers = 0;

function destroyMeasureMirror(): void {
  if (!mirrorEl) return;
  mirrorEl.value = '';
  mirrorEl.remove();
  mirrorEl = null;
}

function getMeasureMirror(): HTMLTextAreaElement | null {
  if (typeof document === 'undefined' || !document.body) return null;
  if (mirrorEl && mirrorEl.isConnected) return mirrorEl;
  const ta = document.createElement('textarea');
  ta.tabIndex = -1;
  ta.readOnly = true;
  ta.setAttribute('aria-hidden', 'true');
  ta.style.position = 'fixed';
  ta.style.top = '-99999px';
  ta.style.left = '-99999px';
  ta.style.visibility = 'hidden';
  ta.style.pointerEvents = 'none';
  ta.style.zIndex = '-1';
  ta.style.margin = '0';
  ta.style.resize = 'none';
  ta.style.overflowX = 'hidden';
  ta.style.overflowY = 'hidden';
  ta.style.boxSizing = 'border-box';
  ta.style.contain = 'strict';
  document.body.appendChild(ta);
  mirrorEl = ta;
  return ta;
}

/**
 * Measures the natural border-box height of a live DOM `<textarea>` using an off-screen mirror node,
 * so the live focused textarea is NEVER collapsed to `height: auto` and its parent dock NEVER reflows
 * or changes height by even a subpixel on same-line keystrokes (preventing sibling scroller jumps and
 * Windows WebView2 IME candidate window jitter).
 */
function measureNaturalHeightOffscreen(el: HTMLTextAreaElement, cs: CSSStyleDeclaration, border: number): number | null {
  if (typeof HTMLTextAreaElement === 'undefined' || !(el instanceof HTMLTextAreaElement)) return null;
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0) return null;
  const mirror = getMeasureMirror();
  if (!mirror) return null;

  try {
    for (const prop of MIRROR_STYLE_PROPS) {
      mirror.style[prop] = cs[prop];
    }
    mirror.rows = Math.max(1, el.rows || 1);
    mirror.style.width = `${rect.width}px`;
    mirror.style.minHeight = cs.minHeight && cs.minHeight !== 'auto' ? cs.minHeight : '0px';
    mirror.style.maxHeight = 'none';
    mirror.style.height = 'auto';
    mirror.value = el.value;
    return mirror.scrollHeight + border;
  } finally {
    // Never retain user draft text in the hidden DOM node; if no hook owns the mirror, remove it immediately.
    mirror.value = '';
    if (activeMirrorUsers <= 0) destroyMeasureMirror();
  }
}

/**
 * Resize a `<textarea>` to fit its content (capped by CSS `max-height` or `fallbackMaxHeightPx`)
 * WITHOUT transiently shrinking its parent container or collapsing the focused textarea in-flow.
 *
 * Returns the height delta in CSS pixels (`> 0` when grown, `< 0` when shrunk, `0` unchanged).
 */
export function autoResizeTextarea(el: HTMLTextAreaElement, fallbackMaxHeightPx?: number): number {
  if (el.clientWidth <= 0) return 0; // Hidden (`display: none` tab): never collapse to 0px.

  const prevHeight = el.offsetHeight;
  const cs = getComputedStyle(el);
  const cssMax = Number.parseFloat(cs.maxHeight);
  const cap = Number.isFinite(cssMax) && cssMax > 0 ? cssMax : fallbackMaxHeightPx;
  const border = Math.max(0, el.offsetHeight - el.clientHeight);

  // Fast path 1: already capped at maxHeight and content still overflows -> zero geometry writes,
  // preserving internal `el.scrollTop` and caret stability while typing past the cap.
  if (cap !== undefined && el.scrollHeight + border > cap + 1 && Math.abs(prevHeight - cap) <= 1) {
    if (el.style.overflowY !== 'auto') el.style.overflowY = 'auto';
    return 0;
  }

  // Real browser DOM path: measure in an isolated off-screen mirror textarea so the live focused
  // textarea and its parent composer NEVER collapse or trigger a forced layout of `.sv-scroll`.
  const offscreenNatural = measureNaturalHeightOffscreen(el, cs, border);
  if (offscreenNatural !== null) {
    const capped = cap !== undefined && offscreenNatural > cap;
    const target = capped ? cap : offscreenNatural;
    const targetPx = Math.ceil(target);
    const nextOverflow = capped ? 'auto' : 'hidden';
    const curInlinePx = Number.parseFloat(el.style.height);
    const heightChanged = !Number.isFinite(curInlinePx) || Math.abs(curInlinePx - targetPx) >= 0.5;
    if (heightChanged) {
      el.style.height = `${targetPx}px`;
    }
    if (el.style.overflowY !== nextOverflow) {
      el.style.overflowY = nextOverflow;
    }
    return heightChanged ? targetPx - prevHeight : 0;
  }

  // Fallback path (non-DOM unit tests / environments without document.body):
  // Fast path 2: no scrollbar distorting inner width and content strictly grew past current height ->
  // expand directly without ever collapsing to `auto`.
  if (el.style.overflowY === 'hidden' && el.scrollHeight > el.clientHeight + 1) {
    const natural = el.scrollHeight + border;
    const capped = cap !== undefined && natural > cap;
    const target = capped ? cap : natural;
    el.style.height = `${Math.ceil(target)}px`;
    el.style.overflowY = capped ? 'auto' : 'hidden';
    return target - prevHeight;
  }

  // General fallback: lock parent's `min-height` while measuring `height: auto`.
  const parent = el.parentElement;
  const prevParentMinH = parent ? parent.style.minHeight : '';
  const prevScrollTop = el.scrollTop;

  if (parent) {
    const parentRect = parent.getBoundingClientRect();
    if (parentRect.height > 0) {
      const pcs = getComputedStyle(parent);
      let lockH = Math.ceil(parentRect.height);
      if (pcs.boxSizing !== 'border-box') {
        const padBorder =
          (Number.parseFloat(pcs.paddingTop) || 0) +
          (Number.parseFloat(pcs.paddingBottom) || 0) +
          (Number.parseFloat(pcs.borderTopWidth) || 0) +
          (Number.parseFloat(pcs.borderBottomWidth) || 0);
        lockH = Math.max(0, Math.ceil(parentRect.height - padBorder));
      }
      parent.style.minHeight = `${lockH}px`;
    }
  }

  try {
    el.style.overflowY = 'hidden';
    el.style.height = 'auto';
    const natural = el.scrollHeight + border;
    const capped = cap !== undefined && natural > cap;
    const target = capped ? cap : natural;
    el.style.height = `${Math.ceil(target)}px`;
    el.style.overflowY = capped ? 'auto' : 'hidden';
    return target - prevHeight;
  } finally {
    if (parent) parent.style.minHeight = prevParentMinH;
    if (el.scrollTop !== prevScrollTop) el.scrollTop = prevScrollTop;
  }
}

export interface AutoResizeTextareaOptions {
  fallbackMaxHeightPx?: number;
  /** Re-bind when a conditionally rendered textarea mounts/unmounts. */
  mounted?: boolean;
  /** Called synchronously before paint when the textarea grew taller. */
  onGrow?: () => void;
}

/**
 * Synchronously auto-size a textarea before paint on value changes AND whenever its border-box
 * width changes (e.g. toggling Inspector, window resize, or returning from a hidden tab).
 */
export function useAutoResizeTextarea(
  ref: RefObject<HTMLTextAreaElement | null>,
  value: string,
  opts?: AutoResizeTextareaOptions,
): void {
  const fallbackMax = opts?.fallbackMaxHeightPx;
  const mounted = opts?.mounted ?? true;
  const onGrowRef = useRef(opts?.onGrow);
  useLayoutEffect(() => {
    onGrowRef.current = opts?.onGrow;
  });

  // Track active mounted auto-resize hooks so the shared off-screen mirror node is removed
  // cleanly from `document.body` once the last textarea unmounts.
  useLayoutEffect(() => {
    if (!mounted) return;
    activeMirrorUsers++;
    return () => {
      activeMirrorUsers = Math.max(0, activeMirrorUsers - 1);
      if (activeMirrorUsers === 0) destroyMeasureMirror();
    };
  }, [mounted]);

  useLayoutEffect(() => {
    if (!mounted) return;
    const el = ref.current;
    if (!el) return;
    const delta = autoResizeTextarea(el, fallbackMax);
    if (delta > 0.5) onGrowRef.current?.();
  }, [ref, value, mounted, fallbackMax]);

  useLayoutEffect(() => {
    if (!mounted) return;
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let lastWidth = el.offsetWidth;
    const ro = new ResizeObserver(() => {
      const box = ref.current;
      if (!box) return;
      const w = box.offsetWidth;
      if (Math.abs(w - lastWidth) <= 0.5) return;
      lastWidth = w;
      if (w > 0) {
        const delta = autoResizeTextarea(box, fallbackMax);
        if (delta > 0.5) onGrowRef.current?.();
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, mounted, fallbackMax]);
}
