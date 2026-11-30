import { useSyncExternalStore } from 'react';

export type BackdropEffect = 'none' | 'meteors' | 'snow' | 'aurora' | 'fireflies' | 'rain';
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
    id: 'meteors',
    label: '星夜流星',
    shortLabel: '流星',
    desc: '深空银河、微弱呼吸星座与烧蚀星烬流星，高档叠加冷蓝暮光天穹与星光细边',
    uiTrait: '呼吸星座与深空星光细边',
    mood: '深邃诗意',
  },
  {
    id: 'snow',
    label: '静夜落雪',
    shortLabel: '落雪',
    desc: '轻风四层飞雪落向底边积起柔和月光雪坡与窗檐微雪，高档呈现窗角凝霜雾化与冷冽霜釉微光',
    uiTrait: '窗角薄霜、冷釉微光与月光雪坡',
    mood: '冬夜积雪',
  },
  {
    id: 'aurora',
    label: '极光微幕',
    shortLabel: '极光',
    desc: '极地亮裙光幕与垂帘光柱流转，高档叠加冰湖微光倒影与极地虹彩边缘光晕',
    uiTrait: '极地光幕、虹彩细边与冰湖倒影',
    mood: '极地光幕',
  },
  {
    id: 'fireflies',
    label: '林间流萤',
    shortLabel: '流萤',
    desc: '暖金流萤划出微光弧线并偶停于窗沿呼吸闪烁，高档呈现夏夜暖雾光晕与温润琥珀细边',
    uiTrait: '暖雾微光、流萤弧线与栖息光点',
    mood: '温润治愈',
  },
  {
    id: 'rain',
    label: '细雨微澜',
    shortLabel: '细雨',
    desc: '三层斜雨敲打卡片檐口溅起微花并落入底边积水涟漪，高档配玻璃滑滴流痕与湿润水汽微光',
    uiTrait: '玻璃滑滴、湿润水汽与积水涟漪',
    mood: '雨夜白噪',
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

export function parseBackdropEffect(raw: string | null | undefined): BackdropEffect {
  return raw && VALID_EFFECTS.has(raw) ? (raw as BackdropEffect) : DEFAULT_BACKDROP_EFFECT;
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

function effectiveOf(): BackdropEffect {
  return previewEffect ?? currentEffect;
}

function applyDomBackdrop(): void {
  if (typeof document === 'undefined') return;
  const el = document.documentElement;
  el.dataset.backdrop = effectiveOf();
  el.dataset.backdropSaved = currentEffect;
  el.dataset.backdropIntensity = currentIntensity;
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
