import { useSyncExternalStore } from 'react';

export type BackdropEffect = 'none' | 'meteors' | 'snow' | 'rain' | 'embers' | 'abyss';
export type BackdropIntensity = 'subtle' | 'balanced' | 'vivid';

export interface BackdropPresetMeta {
  id: BackdropEffect;
  label: string;
  shortLabel: string;
  desc: string;
  uiTrait: string;
  mood: string;
}

export interface BackdropIntensityMeta {
  id: BackdropIntensity;
  label: string;
  multiplier: number;
  desc: string;
  uiSummary: string;
}

export const BACKDROP_PRESETS: readonly BackdropPresetMeta[] = [
  {
    id: 'none',
    label: '纯净底色',
    shortLabel: '纯净',
    desc: '关闭全部动态背景与环境材质，零渲染开销，回归纯粹暗色界面',
    uiTrait: '原生极简暗色界面',
    mood: '极致专注',
  },
  {
    id: 'rain',
    label: '雨夜窗棂',
    shortLabel: '细雨',
    desc: '屏幕玻璃黏滞滑滴与微珠水痕、细锐斜雨和偶发远方片状闪电，高档配湿润水汽微光与积水涟漪',
    uiTrait: '玻璃滑滴、远方微闪与湿润水痕',
    mood: '雨夜观窗',
  },
  {
    id: 'snow',
    label: '静夜落雪',
    shortLabel: '落雪',
    desc: '柳絮绒雪与多变碎玉随阵风涡流翻飞，暖黄街灯柔光穿雪，窗檐披白纱偶有雪团扑簌跌落，支持可选冬夜听雪',
    uiTrait: '暖灯穿雪、窗檐白纱、雪团扑簌与轻拂微融',
    mood: '童话冬夜',
  },
  {
    id: 'embers',
    label: '壁炉余烬',
    shortLabel: '余烬',
    desc: '底部热对流升腾火星随气流卷旋并冷却由金白转暗红熄灭，高档叠加暖炉微光与古铜细边',
    uiTrait: '热对流火星、暖炉微光与古铜细边',
    mood: '深夜暖炉',
  },
  {
    id: 'abyss',
    label: '深海微光',
    shortLabel: '深海',
    desc: '顶幕慢速水波折射焦散、暗流悬浮微尘与浮力摇摆微气泡，营造低干扰深潜心流空间',
    uiTrait: '折射焦散、悬浮微尘与静谧水纹',
    mood: '深潜专注',
  },
  {
    id: 'meteors',
    label: '星夜流星',
    shortLabel: '流星',
    desc: '深空银河、微弱呼吸星座与烧蚀星烬流星，高档叠加冷蓝暮光天穹与星光细边',
    uiTrait: '呼吸星座与深空星光细边',
    mood: '深邃诗意',
  },
] as const;

export const BACKDROP_INTENSITIES: readonly BackdropIntensityMeta[] = [
  {
    id: 'subtle',
    label: '低',
    multiplier: 1.42,
    desc: '仅保留清晰动态背景与最低消耗，不叠加界面材质，适合极致省电与纯粹阅读',
    uiSummary: '纯背景粒子 · 最低耗',
  },
  {
    id: 'balanced',
    label: '中',
    multiplier: 1.85,
    desc: '推荐默认：更饱满的氛围层次与轻度界面色温融合，兼顾沉浸感与清晰编码',
    uiSummary: '丰富粒子 + 轻度 UI 融合',
  },
  {
    id: 'vivid',
    label: '高',
    multiplier: 2.35,
    desc: '最强沉浸：完整多层动态氛围 + 界面专属冰霜/凝露/光棱材质，静态渲染低开销',
    uiSummary: '全层氛围 + 专属 UI 材质凝结',
  },
] as const;

export const DEFAULT_BACKDROP_EFFECT: BackdropEffect = 'none';
export const DEFAULT_BACKDROP_INTENSITY: BackdropIntensity = 'balanced';

const EFFECT_KEY = 'wb.backdrop';
const INTENSITY_KEY = 'wb.backdropIntensity';

const VALID_EFFECTS = new Set<string>(BACKDROP_PRESETS.map((p) => p.id));
const VALID_INTENSITIES = new Set<string>(BACKDROP_INTENSITIES.map((i) => i.id));

const listeners = new Set<() => void>();

const LEGACY_EFFECT_MIGRATION: Record<string, BackdropEffect> = {
  aurora: 'abyss',
  fireflies: 'embers',
};

export function parseBackdropEffect(raw: string | null | undefined): BackdropEffect {
  if (!raw) return DEFAULT_BACKDROP_EFFECT;
  if (VALID_EFFECTS.has(raw)) return raw as BackdropEffect;
  return LEGACY_EFFECT_MIGRATION[raw] ?? DEFAULT_BACKDROP_EFFECT;
}

export function parseBackdropIntensity(raw: string | null | undefined): BackdropIntensity {
  return raw && VALID_INTENSITIES.has(raw) ? (raw as BackdropIntensity) : DEFAULT_BACKDROP_INTENSITY;
}

export function intensityMultiplier(intensity: BackdropIntensity): number {
  return BACKDROP_INTENSITIES.find((x) => x.id === intensity)?.multiplier ?? 1.0;
}

export function presetMetaOf(effect: BackdropEffect): BackdropPresetMeta {
  return BACKDROP_PRESETS.find((x) => x.id === effect) ?? BACKDROP_PRESETS[0];
}

function readStoredEffect(): BackdropEffect {
  try {
    return parseBackdropEffect(localStorage.getItem(EFFECT_KEY));
  } catch {
    return DEFAULT_BACKDROP_EFFECT;
  }
}

function readStoredIntensity(): BackdropIntensity {
  try {
    return parseBackdropIntensity(localStorage.getItem(INTENSITY_KEY));
  } catch {
    return DEFAULT_BACKDROP_INTENSITY;
  }
}

let currentEffect: BackdropEffect = readStoredEffect();
let currentIntensity: BackdropIntensity = readStoredIntensity();
let previewEffect: BackdropEffect | null = null;
let overlayOpenCount = 0;
let popoverOpenCount = 0;

function effectiveOf(): BackdropEffect {
  return previewEffect ?? currentEffect;
}

function applyDomBackdrop(): void {
  if (typeof document === 'undefined') return;
  const el = document.documentElement;
  // Keep :root[data-backdrop] bound strictly to the committed effect so hover preview
  // never triggers full-document custom-property style recalculation or card repaints.
  el.dataset.backdrop = currentEffect;
  el.dataset.backdropSaved = currentEffect;
  el.dataset.backdropIntensity = currentIntensity;
  if (previewEffect !== null) el.dataset.backdropPreview = previewEffect;
  else delete el.dataset.backdropPreview;
}

function emit(): void {
  applyDomBackdrop();
  for (const fn of listeners) fn();
}

export function initBackdrop(): { effect: BackdropEffect; intensity: BackdropIntensity } {
  currentEffect = readStoredEffect();
  currentIntensity = readStoredIntensity();
  previewEffect = null;
  applyDomBackdrop();
  return { effect: currentEffect, intensity: currentIntensity };
}

export function getBackdropEffect(): BackdropEffect {
  return currentEffect;
}

export function getBackdropIntensity(): BackdropIntensity {
  return currentIntensity;
}

export function getBackdropPreview(): BackdropEffect | null {
  return previewEffect;
}

export function getEffectiveBackdropEffect(): BackdropEffect {
  return effectiveOf();
}

export function isBackdropOverlayOpen(): boolean {
  return overlayOpenCount > 0;
}

export function isBackdropPopoverOpen(): boolean {
  return popoverOpenCount > 0;
}

// Tracks open preview surfaces (quick popover / Settings Appearance tab) so the fullscreen
// canvas can pause its continuous loop while a preview stage is actively animating.
// Passing isPopover=true also pauses the Settings preview stage if both are open simultaneously.
export function acquireBackdropOverlay(isPopover = false): () => void {
  overlayOpenCount++;
  if (isPopover) popoverOpenCount++;
  if (overlayOpenCount === 1 || (isPopover && popoverOpenCount === 1)) {
    for (const fn of listeners) fn();
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    overlayOpenCount = Math.max(0, overlayOpenCount - 1);
    if (isPopover) popoverOpenCount = Math.max(0, popoverOpenCount - 1);
    if (overlayOpenCount === 0 || (isPopover && popoverOpenCount === 0)) {
      for (const fn of listeners) fn();
    }
  };
}

export function setBackdropEffect(next: BackdropEffect): void {
  const valid = parseBackdropEffect(next);
  const changed = valid !== currentEffect || previewEffect !== null;
  currentEffect = valid;
  previewEffect = null;
  try {
    localStorage.setItem(EFFECT_KEY, valid);
  } catch {
    // ignore storage errors
  }
  if (changed) emit();
  else applyDomBackdrop();
}

export function setBackdropIntensity(next: BackdropIntensity): void {
  const valid = parseBackdropIntensity(next);
  if (valid === currentIntensity) {
    applyDomBackdrop();
    return;
  }
  currentIntensity = valid;
  try {
    localStorage.setItem(INTENSITY_KEY, valid);
  } catch {
    // ignore storage errors
  }
  emit();
}

// Transient hover preview: updates the live workspace canvas without writing to localStorage.
export function setBackdropPreview(next: BackdropEffect | null): void {
  const valid = next === null ? null : parseBackdropEffect(next);
  if (valid === previewEffect) return;
  previewEffect = valid;
  emit();
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function useBackdropEffect(): BackdropEffect {
  return useSyncExternalStore(subscribe, getBackdropEffect, getBackdropEffect);
}

export function useBackdropIntensity(): BackdropIntensity {
  return useSyncExternalStore(subscribe, getBackdropIntensity, getBackdropIntensity);
}

export function useBackdropPreview(): BackdropEffect | null {
  return useSyncExternalStore(subscribe, getBackdropPreview, getBackdropPreview);
}

export function useEffectiveBackdropEffect(): BackdropEffect {
  return useSyncExternalStore(subscribe, getEffectiveBackdropEffect, getEffectiveBackdropEffect);
}

export function useBackdropOverlayOpen(): boolean {
  return useSyncExternalStore(subscribe, isBackdropOverlayOpen, isBackdropOverlayOpen);
}

export function useBackdropPopoverOpen(): boolean {
  return useSyncExternalStore(subscribe, isBackdropPopoverOpen, isBackdropPopoverOpen);
}
