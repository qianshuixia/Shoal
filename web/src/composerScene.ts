import { useSyncExternalStore } from 'react';

export type ComposerSceneId = 'none' | 'lantern-fair';

export type ComposerSceneActivity = 'idle' | 'sending' | 'thinking' | 'tool' | 'subagent' | 'compacting';

export interface ComposerSceneState {
  activity: ComposerSceneActivity;
  /** 0-100 live prompt context occupancy */
  usedPercent: number;
  /** 0-1 prompt cache hit rate, or null when unavailable */
  cacheHitRate: number | null;
  /** Increments each time an AI turn completes cleanly (working -> idle/needs_you without error/block/interrupt) */
  completeSeq: number;
  /** Increments each time context compacts (deduped across activity & block signals) */
  compactSeq: number;
  /** Hide/soften frieze when popovers, prompt cards, or slash menus occupy the top edge */
  obstructed?: boolean;
  /** Collapse reserved top margin when an in-flow dock banner/card (not slash menu) sits right above composer */
  yieldHeadroom?: boolean;
  /** Dim slightly while the user is composing a tall multi-line message */
  typingDense?: boolean;
}

export interface ComposerSceneMeta {
  id: 'lantern-fair';
  label: string;
  festivalTag: string;
  desc: string;
  storyIdle: string;
  storyWork: string;
  storyComplete: string;
  storyContext: string;
  accent: string;
  credit: string;
}

export const LANTERN_FAIR_META: ComposerSceneMeta = {
  id: 'lantern-fair',
  label: '上元灯市',
  festivalTag: '元宵节',
  desc: '牌楼、花灯摊、包子铺、红梅小羊、石桥与茶楼沿输入框展开，随 AI 状态与上下文实时演绎元宵灯街',
  storyIdle: '游人逛摊、蒸笼冒热气、红梅小羊轻嗅',
  storyWork: '红衣游人提灯穿街过桥，推开茶楼格扇入内',
  storyComplete: '夜空绽放金色打铁花，高缓存时宫灯提亮',
  storyContext: '茶楼檐角红纸鞭炮每 5% 接长一枚，压缩自下而上逐节燃放',
  accent: '#ef6b39',
  credit: 'MIT · Games55k/antigravity-lantern-fair',
};

export const DEFAULT_COMPOSER_SCENE: ComposerSceneId = 'lantern-fair';
export const COMPACT_DEDUPE_MS = 3000;

const SCENE_KEY = 'wb.composerScene';
const listeners = new Set<() => void>();

/**
 * Normalizes persisted preference. Only explicit 'none' disables the scene;
 * missing or retired scene IDs gracefully fall back to 'lantern-fair'.
 */
export function parseComposerScene(raw: string | null | undefined): ComposerSceneId {
  return raw === 'none' ? 'none' : DEFAULT_COMPOSER_SCENE;
}

// ============================================================================
// Pure State Trackers & Deduplication Helpers (unit-tested)
// ============================================================================

export interface SceneSignalTracker {
  sessionId: string | null;
  streamHydrated: boolean;
  working: boolean;
  compactCount: number;
  compacting: boolean;
  lastCompactAt: number;
}

export interface SceneSignalSample {
  sessionId: string | null;
  hasStreamState: boolean;
  working: boolean;
  exited: boolean;
  blocked: boolean;
  hasTurnError: boolean;
  hasLimit: boolean;
  sessionInterrupted: boolean;
  userInterrupted: boolean;
  hasPromptOrQuestion: boolean;
  compactCount: number;
  compacting: boolean;
  nowMs: number;
}

export interface SceneSignalResult {
  next: SceneSignalTracker;
  emitComplete: boolean;
  emitCompact: boolean;
}

export function createSceneSignalTracker(initial: {
  sessionId: string | null;
  hasStreamState: boolean;
  working: boolean;
  compactCount: number;
  compacting: boolean;
}): SceneSignalTracker {
  return {
    sessionId: initial.sessionId,
    streamHydrated: initial.hasStreamState,
    working: initial.working,
    compactCount: initial.hasStreamState ? initial.compactCount : 0,
    compacting: initial.compacting,
    lastCompactAt: -Infinity,
  };
}

/**
 * Pure transition reducer for turn completion (iron-flower celebration) and compaction (firecracker burn).
 * - Suppresses completion on exits, permission/startup blocks, turn errors, quota limits, prompts, or user interrupts.
 * - Uses first arrived streamState as compactCount baseline so opening a historical session never false-burns.
 * - Deduplicates compact block arrival vs. compacting phase exit within COMPACT_DEDUPE_MS.
 */
export function reduceSceneSignals(
  prev: SceneSignalTracker,
  sample: SceneSignalSample,
): SceneSignalResult {
  if (prev.sessionId !== sample.sessionId) {
    return {
      next: createSceneSignalTracker(sample),
      emitComplete: false,
      emitCompact: false,
    };
  }

  const uncleanStop =
    sample.exited ||
    sample.blocked ||
    sample.hasTurnError ||
    sample.hasLimit ||
    sample.sessionInterrupted ||
    sample.userInterrupted ||
    sample.hasPromptOrQuestion;

  const emitComplete = prev.working && !sample.working && !uncleanStop;

  // Establish initial compactCount baseline when streamState hydrates for the first time on this session
  const hydratedNow = !prev.streamHydrated && sample.hasStreamState;
  const effectivePrevCompactCount = hydratedNow ? sample.compactCount : prev.compactCount;

  const compactBlockAdded = sample.hasStreamState && sample.compactCount > effectivePrevCompactCount;
  const compactPhaseSucceeded = prev.compacting && !sample.compacting && !uncleanStop;

  let emitCompact = false;
  let lastCompactAt = prev.lastCompactAt;
  if ((compactBlockAdded || compactPhaseSucceeded) && sample.nowMs - prev.lastCompactAt >= COMPACT_DEDUPE_MS) {
    emitCompact = true;
    lastCompactAt = sample.nowMs;
  }

  return {
    next: {
      sessionId: sample.sessionId,
      streamHydrated: prev.streamHydrated || sample.hasStreamState,
      working: sample.working,
      compactCount: sample.hasStreamState ? sample.compactCount : effectivePrevCompactCount,
      compacting: sample.compacting,
      lastCompactAt,
    },
    emitComplete,
    emitCompact,
  };
}

export interface GarlandSyncState {
  lastPct: number;
  lastCompactSeq: number;
  recentCompactUntil: number;
}

export interface GarlandSyncDecision {
  next: GarlandSyncState;
  update?: { pct: number; reset: boolean; burn: boolean };
}

/**
 * Bidirectional deduplication between explicit compactSeq signals and context usedPercent drops:
 * - Whichever arrives first (compactSeq or >=15% drop) triggers one burn and arms COMPACT_DEDUPE_MS.
 * - The delayed companion signal within the window updates the strand smoothly without burning a second time.
 */
export function decideGarlandTransition(
  prev: GarlandSyncState,
  input: { pct: number; compactSeq: number; nowMs: number; preview?: boolean },
): GarlandSyncDecision {
  const pct = Math.max(0, Math.min(100, Number(input.pct) || 0));
  const firstRun = prev.lastPct < 0;

  if (firstRun) {
    return {
      next: { lastPct: pct, lastCompactSeq: input.compactSeq, recentCompactUntil: prev.recentCompactUntil },
      update: { pct, reset: true, burn: false },
    };
  }

  const compactTriggered = prev.lastCompactSeq >= 0 && input.compactSeq > prev.lastCompactSeq;
  const inDedupeWindow = input.nowMs <= prev.recentCompactUntil;
  const pctDroppedHard = prev.lastPct - pct >= 15;

  if (compactTriggered) {
    if (inDedupeWindow && !input.preview) {
      // Already burned via an earlier pct drop; only sync real pct smoothly if changed
      return {
        next: { lastPct: pct, lastCompactSeq: input.compactSeq, recentCompactUntil: prev.recentCompactUntil },
        update: pct !== prev.lastPct ? { pct, reset: false, burn: false } : undefined,
      };
    }
    const burnTarget = pct >= prev.lastPct && prev.lastPct > 5
      ? Math.max(5, Math.round(prev.lastPct * 0.15))
      : pct;
    return {
      next: {
        lastPct: burnTarget,
        lastCompactSeq: input.compactSeq,
        recentCompactUntil: input.nowMs + COMPACT_DEDUPE_MS,
      },
      update: { pct: burnTarget, reset: false, burn: true },
    };
  }

  if (pct !== prev.lastPct) {
    const shouldBurn = pctDroppedHard && !inDedupeWindow;
    return {
      next: {
        lastPct: pct,
        lastCompactSeq: input.compactSeq,
        recentCompactUntil: shouldBurn ? input.nowMs + COMPACT_DEDUPE_MS : prev.recentCompactUntil,
      },
      update: { pct, reset: false, burn: shouldBurn },
    };
  }

  return {
    next: { lastPct: prev.lastPct, lastCompactSeq: input.compactSeq, recentCompactUntil: prev.recentCompactUntil },
  };
}

// ============================================================================
// Dynamic Chinese New Year Tablet Calculator (works across all future years)
// ============================================================================

const DAY_MS = 86_400_000;
const BJ_OFFSET_MS = 8 * 3_600_000;
const cnyDayCache = new Map<number, number>();

const LUNAR_CNY_FMT = (() => {
  try {
    return new Intl.DateTimeFormat('en-US-u-ca-chinese', {
      month: 'numeric',
      day: 'numeric',
      timeZone: 'Asia/Shanghai',
    });
  } catch {
    return null;
  }
})();

// Authoritative Chinese New Year (Lunar 1/1) dates (GB/T 33661-2017 / Purple Mountain Observatory),
// needed for edge years like 2027 where New Moon falls at 23:56 CST on Feb 6 (ICU diverges by 1 day).
const AUTHORITATIVE_CNY_UTC: Record<number, number> = {
  2026: Date.UTC(2026, 1, 17),
  2027: Date.UTC(2027, 1, 6),
  2028: Date.UTC(2028, 0, 26),
  2029: Date.UTC(2029, 1, 13),
  2030: Date.UTC(2030, 1, 3),
  2031: Date.UTC(2031, 0, 23),
  2032: Date.UTC(2032, 1, 11),
  2033: Date.UTC(2033, 0, 31),
  2034: Date.UTC(2034, 1, 19),
  2035: Date.UTC(2035, 1, 8),
  2036: Date.UTC(2036, 0, 28),
};

/**
 * Finds the Beijing civil day index of Chinese New Year (Lunar 1/1) for a Gregorian year.
 * Uses authoritative GB/T 33661 dates for 2026-2036, and dynamically computes via ICU Chinese calendar beyond 2036.
 */
export function findCnyBeijingDay(gregorianYear: number): number | null {
  const cached = cnyDayCache.get(gregorianYear);
  if (cached !== undefined) return cached;

  const exact = AUTHORITATIVE_CNY_UTC[gregorianYear];
  if (exact !== undefined) {
    const bjDay = Math.floor(exact / DAY_MS);
    cnyDayCache.set(gregorianYear, bjDay);
    return bjDay;
  }

  if (LUNAR_CNY_FMT) {
    const startUtc = Date.UTC(gregorianYear, 0, 20);
    for (let offset = 0; offset <= 33; offset++) {
      // Noon Beijing time = UTC 04:00 avoids any midnight boundary ambiguity
      const probeMs = startUtc + offset * DAY_MS + 4 * 3_600_000;
      const parts = LUNAR_CNY_FMT.formatToParts(new Date(probeMs));
      const m = parts.find((p) => p.type === 'month')?.value;
      const d = parts.find((p) => p.type === 'day')?.value;
      if (m === '1' && d === '1') {
        const bjDay = Math.floor((probeMs + BJ_OFFSET_MS) / DAY_MS);
        cnyDayCache.set(gregorianYear, bjDay);
        return bjDay;
      }
    }
  }
  return null;
}

export function computeLanternTablet(nowMs: number): { label: string; counting: boolean; bjDay: number } {
  const bjMs = nowMs + BJ_OFFSET_MS;
  const bjDay = Math.floor(bjMs / DAY_MS);
  const bjYear = new Date(bjMs).getUTCFullYear();

  for (const year of [bjYear, bjYear + 1]) {
    const cnyDay = findCnyBeijingDay(year);
    if (cnyDay === null) continue;
    const diff = cnyDay - bjDay;
    if (diff > 0) {
      return { label: String(diff), counting: true, bjDay };
    }
    if (diff >= -15) {
      return { label: diff === -14 ? '上元灯市' : '新春大吉', counting: false, bjDay };
    }
  }
  return { label: '上元灯市', counting: false, bjDay };
}

// ============================================================================
// External Store for Composer Scene Preference & Hover Preview
// ============================================================================

function readStoredScene(): ComposerSceneId {
  try {
    return parseComposerScene(localStorage.getItem(SCENE_KEY));
  } catch {
    return DEFAULT_COMPOSER_SCENE;
  }
}

let currentScene: ComposerSceneId = readStoredScene();
let previewScene: ComposerSceneId | null = null;

function emit(): void {
  for (const fn of listeners) fn();
}

export function getComposerScene(): ComposerSceneId {
  return currentScene;
}

export function getComposerScenePreview(): ComposerSceneId | null {
  return previewScene;
}

export function getEffectiveComposerScene(): ComposerSceneId {
  return previewScene ?? currentScene;
}

export function setComposerScene(next: ComposerSceneId): void {
  const valid = parseComposerScene(next);
  const changed = valid !== currentScene || previewScene !== null;
  currentScene = valid;
  previewScene = null;
  try {
    localStorage.setItem(SCENE_KEY, valid);
  } catch {
    // ignore storage errors
  }
  if (changed) emit();
}

export function setComposerScenePreview(next: ComposerSceneId | null): void {
  const valid = next === null ? null : parseComposerScene(next);
  if (valid === previewScene) return;
  previewScene = valid;
  emit();
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function useComposerScene(): ComposerSceneId {
  return useSyncExternalStore(subscribe, getComposerScene, getComposerScene);
}

export function useComposerScenePreview(): ComposerSceneId | null {
  return useSyncExternalStore(subscribe, getComposerScenePreview, getComposerScenePreview);
}

export function useEffectiveComposerScene(): ComposerSceneId {
  return useSyncExternalStore(subscribe, getEffectiveComposerScene, getEffectiveComposerScene);
}
