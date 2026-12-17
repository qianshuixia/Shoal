import { describe, expect, it } from 'vitest';
import {
  COMPACT_DEDUPE_MS,
  computeLanternTablet,
  createSceneSignalTracker,
  decideGarlandTransition,
  DEFAULT_COMPOSER_SCENE,
  LANTERN_FAIR_META,
  parseComposerScene,
  reduceSceneSignals,
  type SceneSignalSample,
} from './composerScene.ts';

function baseSample(overrides: Partial<SceneSignalSample> = {}): SceneSignalSample {
  return {
    sessionId: 's1',
    hasStreamState: true,
    working: false,
    exited: false,
    blocked: false,
    hasTurnError: false,
    hasLimit: false,
    sessionInterrupted: false,
    userInterrupted: false,
    hasPromptOrQuestion: false,
    compactCount: 0,
    compacting: false,
    nowMs: 10_000,
    ...overrides,
  };
}

describe('composerScene', () => {
  it('defaults to lantern-fair enabled and migrates retired festival ids cleanly', () => {
    expect(DEFAULT_COMPOSER_SCENE).toBe('lantern-fair');
    expect(parseComposerScene(null)).toBe('lantern-fair');
    expect(parseComposerScene(undefined)).toBe('lantern-fair');
    expect(parseComposerScene('lantern-fair')).toBe('lantern-fair');
    expect(parseComposerScene('none')).toBe('none');
    expect(parseComposerScene('auto')).toBe('lantern-fair');
    expect(parseComposerScene('spring-eve')).toBe('lantern-fair');
    expect(parseComposerScene('mid-autumn')).toBe('lantern-fair');
    expect(LANTERN_FAIR_META.credit).toContain('MIT');
  });

  it('emits completion only on clean turn finish, never on block/error/limit/interrupt/exit/prompt', () => {
    const workingTracker = createSceneSignalTracker({
      sessionId: 's1',
      hasStreamState: true,
      working: true,
      compactCount: 0,
      compacting: false,
    });

    // Clean completion
    expect(reduceSceneSignals(workingTracker, baseSample({ working: false })).emitComplete).toBe(true);

    // Unclean stops must NOT celebrate
    expect(reduceSceneSignals(workingTracker, baseSample({ working: false, blocked: true })).emitComplete).toBe(false);
    expect(reduceSceneSignals(workingTracker, baseSample({ working: false, hasTurnError: true })).emitComplete).toBe(false);
    expect(reduceSceneSignals(workingTracker, baseSample({ working: false, hasLimit: true })).emitComplete).toBe(false);
    expect(reduceSceneSignals(workingTracker, baseSample({ working: false, userInterrupted: true })).emitComplete).toBe(false);
    expect(reduceSceneSignals(workingTracker, baseSample({ working: false, sessionInterrupted: true })).emitComplete).toBe(false);
    expect(reduceSceneSignals(workingTracker, baseSample({ working: false, exited: true })).emitComplete).toBe(false);
    expect(reduceSceneSignals(workingTracker, baseSample({ working: false, hasPromptOrQuestion: true })).emitComplete).toBe(false);
  });

  it('does not false-burn when historical streamState hydrates late with existing compact blocks', () => {
    const t0 = createSceneSignalTracker({
      sessionId: 's1',
      hasStreamState: false,
      working: false,
      compactCount: 0,
      compacting: false,
    });

    // Late arrival of initial history containing 3 prior compactions -> baseline only, no burn
    const r1 = reduceSceneSignals(t0, baseSample({ hasStreamState: true, compactCount: 3, nowMs: 1000 }));
    expect(r1.emitCompact).toBe(false);
    expect(r1.next.compactCount).toBe(3);

    // Subsequent new compaction -> burns once
    const r2 = reduceSceneSignals(r1.next, baseSample({ hasStreamState: true, compactCount: 4, nowMs: 2000 }));
    expect(r2.emitCompact).toBe(true);
  });

  it('deduplicates compacting phase exit and compact block arrival within dedupe window and suppresses failed compaction', () => {
    const t0 = createSceneSignalTracker({
      sessionId: 's1',
      hasStreamState: true,
      working: true,
      compactCount: 1,
      compacting: true,
    });

    // Aborted/errored compaction must not burn
    const aborted = reduceSceneSignals(t0, baseSample({ working: false, compacting: false, hasTurnError: true, compactCount: 1, nowMs: 5000 }));
    expect(aborted.emitCompact).toBe(false);

    // Phase exits cleanly -> burns once
    const r1 = reduceSceneSignals(t0, baseSample({ working: true, compacting: false, compactCount: 1, nowMs: 5000 }));
    expect(r1.emitCompact).toBe(true);

    // Compact block arrives 400ms later -> deduped, must NOT burn a second time
    const r2 = reduceSceneSignals(r1.next, baseSample({ working: true, compacting: false, compactCount: 2, nowMs: 5400 }));
    expect(r2.emitCompact).toBe(false);

    // Another genuine compaction after dedupe window -> burns again
    const r3 = reduceSceneSignals(r2.next, baseSample({ working: true, compacting: false, compactCount: 3, nowMs: 5000 + COMPACT_DEDUPE_MS + 10 }));
    expect(r3.emitCompact).toBe(true);
  });

  it('deduplicates garland firecracker burns regardless of whether pct drop or compactSeq arrives first', () => {
    // Case A: pct drops hard first, then compactSeq arrives 300ms later -> only 1 burn
    let g = { lastPct: -1, lastCompactSeq: -1, recentCompactUntil: 0 };
    g = decideGarlandTransition(g, { pct: 80, compactSeq: 0, nowMs: 1000 }).next;

    const dropFirst = decideGarlandTransition(g, { pct: 20, compactSeq: 0, nowMs: 2000 });
    expect(dropFirst.update).toEqual({ pct: 20, reset: false, burn: true });

    const seqSecond = decideGarlandTransition(dropFirst.next, { pct: 20, compactSeq: 1, nowMs: 2300 });
    expect(seqSecond.update).toBeUndefined();

    // Case B: compactSeq arrives first (pct still 80), then real pct=22 arrives 300ms later -> only 1 burn, then smooth sync to 22
    const seqFirst = decideGarlandTransition(g, { pct: 80, compactSeq: 1, nowMs: 2000 });
    expect(seqFirst.update?.burn).toBe(true);

    const dropSecond = decideGarlandTransition(seqFirst.next, { pct: 22, compactSeq: 1, nowMs: 2300 });
    expect(dropSecond.update).toEqual({ pct: 22, reset: false, burn: false });
  });

  it('computes Chinese New Year countdown and Lantern Festival dynamically past 2036', () => {
    // 2026-12-18 -> 50 days until 2027-02-06 CNY
    expect(computeLanternTablet(Date.parse('2026-12-18T12:00:00+08:00'))).toMatchObject({
      label: '50',
      counting: true,
    });
    // 2027-02-06 -> CNY day
    expect(computeLanternTablet(Date.parse('2027-02-06T12:00:00+08:00'))).toMatchObject({
      label: '新春大吉',
      counting: false,
    });
    // 2027-02-20 -> Lantern Festival (Lunar 1/15)
    expect(computeLanternTablet(Date.parse('2027-02-20T12:00:00+08:00'))).toMatchObject({
      label: '上元灯市',
      counting: false,
    });
    // Year 2040 (beyond old 2036 table): 2040 CNY is 2040-02-12, so 2040-02-02 is 10 days before
    expect(computeLanternTablet(Date.parse('2040-02-02T12:00:00+08:00'))).toMatchObject({
      label: '10',
      counting: true,
    });
  });
});
