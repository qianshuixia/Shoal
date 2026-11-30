import { useSyncExternalStore } from 'react';

export type BackdropEffect = 'none' | 'meteors' | 'snow' | 'aurora' | 'fireflies' | 'rain';
export type BackdropIntensity = 'subtle' | 'balanced' | 'vivid';

export interface BackdropPresetMeta {
  id: BackdropEffect;
  label: string;
  shortLabel: string;
  desc: string;
  mood: string;
}

export interface BackdropIntensityMeta {
  id: BackdropIntensity;
  label: string;
  multiplier: number;
  desc: string;
}

export const BACKDROP_PRESETS: readonly BackdropPresetMeta[] = [
  {
    id: 'none',
    label: '纯净底色',
    shortLabel: '纯净',
    desc: '关闭全部动态背景，零渲染开销，回归纯粹暗色界面',
    mood: '极致专注',
  },
  {
    id: 'meteors',
    label: '星夜流星',
    shortLabel: '流星',
    desc: '细微深空星尘伴随疏落划过的流星尾迹，静谧而有呼吸感',
    mood: '深邃诗意',
  },
  {
    id: 'snow',
    label: '静夜落雪',
    shortLabel: '落雪',
    desc: '三层景深轻雪随缓风飘落，近景柔焦不刺眼，治愈舒缓',
    mood: '冬夜静谧',
  },
  {
    id: 'aurora',
    label: '极光微幕',
    shortLabel: '极光',
    desc: '视口上部低饱和丝绸光带极缓流转，柔化纯黑背景纵深',
    mood: '空间氛围',
  },
  {
    id: 'fireflies',
    label: '林间流萤',
    shortLabel: '流萤',
    desc: '暖金与浅翠微光缓慢游弋呼吸，柔和中和冷色代码界面',
    mood: '温润治愈',
  },
  {
    id: 'rain',
    label: '细雨微澜',
    shortLabel: '细雨',
    desc: '斜向纤细微雨与底边轻淡涟漪，营造雨夜书房沉浸氛围',
    mood: '雨夜白噪',
  },
] as const;

export const BACKDROP_INTENSITIES: readonly BackdropIntensityMeta[] = [
  { id: 'subtle', label: '轻柔', multiplier: 0.62, desc: '极淡存在感，完全隐于余光' },
  { id: 'balanced', label: '适中', multiplier: 1.0, desc: '推荐默认，兼顾氛围与阅读清晰度' },
  { id: 'vivid', label: '鲜明', multiplier: 1.42, desc: '更清晰的氛围层次，适合高亮度环境' },
] as const;

export const DEFAULT_BACKDROP_EFFECT: BackdropEffect = 'meteors';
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
