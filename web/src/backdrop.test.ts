import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BACKDROP_INTENSITIES,
  BACKDROP_PRESETS,
  DEFAULT_BACKDROP_EFFECT,
  DEFAULT_BACKDROP_INTENSITY,
  getBackdropEffect,
  getBackdropIntensity,
  getBackdropPreview,
  getEffectiveBackdropEffect,
  initBackdrop,
  intensityMultiplier,
  parseBackdropEffect,
  parseBackdropIntensity,
  setBackdropEffect,
  setBackdropIntensity,
  setBackdropPreview,
} from './backdrop.ts';
import { BackdropEngine, focalAttenuation, remainingFrameDelayMs } from './backdropEngine.ts';

function mockCtx() {
  const grad = { addColorStop: vi.fn() };
  return {
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    beginPath: vi.fn(),
    closePath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    quadraticCurveTo: vi.fn(),
    arc: vi.fn(),
    ellipse: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    drawImage: vi.fn(),
    createLinearGradient: vi.fn(() => grad),
    createRadialGradient: vi.fn(() => grad),
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineCap: 'butt',
    globalAlpha: 1,
  } as unknown as CanvasRenderingContext2D;
}

describe('backdrop state & persistence', () => {
  beforeEach(() => {
    setBackdropPreview(null);
    setBackdropEffect(DEFAULT_BACKDROP_EFFECT);
    setBackdropIntensity(DEFAULT_BACKDROP_INTENSITY);
  });

  it('validates effect and intensity inputs with safe defaults', () => {
    expect(DEFAULT_BACKDROP_EFFECT).toBe('none');
    expect(DEFAULT_BACKDROP_INTENSITY).toBe('balanced');
    expect(parseBackdropEffect('snow')).toBe('snow');
    expect(parseBackdropEffect('none')).toBe('none');
    expect(parseBackdropEffect('invalid-fx')).toBe(DEFAULT_BACKDROP_EFFECT);
    expect(parseBackdropEffect(null)).toBe(DEFAULT_BACKDROP_EFFECT);

    expect(parseBackdropIntensity('subtle')).toBe('subtle');
    expect(parseBackdropIntensity('vivid')).toBe('vivid');
    expect(parseBackdropIntensity('extreme')).toBe(DEFAULT_BACKDROP_INTENSITY);
    expect(BACKDROP_INTENSITIES.map((i) => i.label)).toEqual(['低', '中', '高']);
    // Low tier starts at the former max baseline (1.42) and climbs through medium and high.
    expect(intensityMultiplier('subtle')).toBeGreaterThanOrEqual(1.4);
    expect(intensityMultiplier('subtle')).toBeLessThan(intensityMultiplier('balanced'));
    expect(intensityMultiplier('balanced')).toBeLessThan(intensityMultiplier('vivid'));
  });

  it('keeps transient preview separate from saved effect and clears on commit', () => {
    setBackdropEffect('meteors');
    setBackdropPreview('snow');
    expect(getBackdropEffect()).toBe('meteors');
    expect(getBackdropPreview()).toBe('snow');
    expect(getEffectiveBackdropEffect()).toBe('snow');

    // Clearing preview reverts cleanly to saved effect.
    setBackdropPreview(null);
    expect(getEffectiveBackdropEffect()).toBe('meteors');

    // Committing an effect clears any active preview.
    setBackdropPreview('aurora');
    setBackdropEffect('rain');
    expect(getBackdropEffect()).toBe('rain');
    expect(getBackdropPreview()).toBeNull();
    expect(getEffectiveBackdropEffect()).toBe('rain');
  });

  it('supports intensity changes and re-initialization', () => {
    setBackdropIntensity('subtle');
    expect(getBackdropIntensity()).toBe('subtle');
    const snap = initBackdrop();
    expect(BACKDROP_PRESETS.some((p) => p.id === snap.effect)).toBe(true);
    expect(BACKDROP_INTENSITIES.some((i) => i.id === snap.intensity)).toBe(true);
  });
});

describe('backdropEngine', () => {
  it('softens fullscreen focal center gently while leaving edges and preview unattenuated', () => {
    const center = focalAttenuation(560, 520, 1000, 1000, 'fullscreen');
    const edge = focalAttenuation(20, 20, 1000, 1000, 'fullscreen');
    const previewCenter = focalAttenuation(560, 520, 1000, 1000, 'preview');

    expect(center).toBeGreaterThanOrEqual(0.78);
    expect(center).toBeLessThan(0.86);
    expect(edge).toBe(1);
    expect(previewCenter).toBe(1);
  });

  it('steps and renders every preset across both themes without throwing', () => {
    for (const theme of ['midnight', 'obsidian'] as const) {
      for (const preset of BACKDROP_PRESETS) {
        const ctx = mockCtx();
        const engine = new BackdropEngine({
          effect: preset.id,
          intensity: 'balanced',
          theme,
          variant: 'fullscreen',
          reducedMotion: false,
        });
        engine.resize(1280, 800);
        // Step across 3 seconds to exercise spawns (meteors/ripples) and wraparounds.
        for (let i = 0; i < 90; i++) engine.step(1 / 30);
        engine.render(ctx);

        expect(ctx.clearRect).toHaveBeenCalledWith(0, 0, 1280, 800);
        if (preset.id === 'none') {
          expect(ctx.fill).not.toHaveBeenCalled();
          expect(ctx.stroke).not.toHaveBeenCalled();
        } else {
          const draws =
            (ctx.fill as ReturnType<typeof vi.fn>).mock.calls.length +
            (ctx.stroke as ReturnType<typeof vi.fn>).mock.calls.length +
            (ctx.fillRect as ReturnType<typeof vi.fn>).mock.calls.length +
            (ctx.drawImage as ReturnType<typeof vi.fn>).mock.calls.length;
          expect(draws).toBeGreaterThan(0);
        }
      }
    }
  });

  it('renders a static composed frame when reducedMotion is enabled', () => {
    const ctx = mockCtx();
    const engine = new BackdropEngine({
      effect: 'meteors',
      intensity: 'balanced',
      theme: 'midnight',
      variant: 'preview',
      reducedMotion: true,
    });
    engine.resize(640, 220);
    engine.step(2.0);
    engine.render(ctx);
    expect((ctx.stroke as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(0);
    expect((ctx.fill as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(0);
  });

  it('caps fullscreen DPR and adapts frame cadence and particle density across subtle/balanced/vivid tiers', () => {
    const aurora = new BackdropEngine({ effect: 'aurora', intensity: 'vivid', theme: 'midnight', variant: 'fullscreen' });
    expect(aurora.recommendedDpr(2)).toBeLessThan(1);
    expect(aurora.recommendedFps()).toBeLessThanOrEqual(20);

    const meteors = new BackdropEngine({ effect: 'meteors', intensity: 'balanced', theme: 'midnight', variant: 'fullscreen' });
    meteors.resize(1440, 900);
    expect(meteors.recommendedDpr(2)).toBe(1);
    // Calm lull before first meteor spawns runs at low fps, then ramps up once a meteor crosses.
    expect(meteors.recommendedFps()).toBeLessThanOrEqual(15);
    for (let i = 0; i < 4; i++) meteors.step(0.15);
    expect(meteors.recommendedFps()).toBeGreaterThanOrEqual(30);

    // Snow scales drawn particle count smoothly from low -> high while keeping FPS bounded.
    const countDraws = (intensity: 'subtle' | 'balanced' | 'vivid') => {
      const ctx = mockCtx();
      const eng = new BackdropEngine({ effect: 'snow', intensity, theme: 'midnight', variant: 'fullscreen' });
      eng.resize(1440, 900);
      eng.step(0.05);
      eng.render(ctx);
      expect(eng.recommendedFps()).toBeLessThanOrEqual(26);
      return (ctx.fill as ReturnType<typeof vi.fn>).mock.calls.length + (ctx.drawImage as ReturnType<typeof vi.fn>).mock.calls.length;
    };
    const lowDraws = countDraws('subtle');
    const midDraws = countDraws('balanced');
    const highDraws = countDraws('vivid');
    expect(midDraws).toBeGreaterThan(lowDraws);
    expect(highDraws).toBeGreaterThan(midDraws);
    expect(highDraws).toBeLessThanOrEqual(250);

    // Snow accumulates along bottom snowdrift and settles flakes on supplied UI ledges without per-frame gradient churn.
    const snow = new BackdropEngine({ effect: 'snow', intensity: 'vivid', theme: 'midnight', variant: 'fullscreen' });
    snow.setLedges([{ left: 20, right: 260, y: 120 }, { left: 280, right: 1400, y: 48 }]);
    snow.resize(1440, 900);
    for (let i = 0; i < 120; i++) snow.step(1 / 24);
    const sCtx1 = mockCtx();
    snow.render(sCtx1);
    expect((sCtx1.quadraticCurveTo as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(20);
    // Repeated render on the same context reuses the cached snowdrift gradient (0 extra createLinearGradient calls).
    (sCtx1.createLinearGradient as ReturnType<typeof vi.fn>).mockClear();
    snow.render(sCtx1);
    expect((sCtx1.createLinearGradient as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);

    // Rain striking supplied UI ledges spawns splash particles.
    const rain = new BackdropEngine({ effect: 'rain', intensity: 'vivid', theme: 'midnight', variant: 'fullscreen' });
    rain.setLedges([{ left: 0, right: 1440, y: 200 }]);
    rain.resize(1440, 900);
    for (let i = 0; i < 60; i++) rain.step(1 / 30);
    const rCtx = mockCtx();
    rain.render(rCtx);
    expect((rCtx.arc as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(0);

    // Changing intensity via setConfig rebuilds scene immediately.
    const live = new BackdropEngine({ effect: 'rain', intensity: 'subtle', theme: 'midnight', variant: 'fullscreen' });
    live.resize(1440, 900);
    const c1 = mockCtx();
    live.render(c1);
    const n1 = (c1.stroke as ReturnType<typeof vi.fn>).mock.calls.length + (c1.fill as ReturnType<typeof vi.fn>).mock.calls.length;
    live.setConfig({ effect: 'rain', intensity: 'vivid', theme: 'midnight', variant: 'fullscreen' });
    const c2 = mockCtx();
    live.render(c2);
    const n2 = (c2.stroke as ReturnType<typeof vi.fn>).mock.calls.length + (c2.fill as ReturnType<typeof vi.fn>).mock.calls.length;
    expect(n2).toBeGreaterThan(n1);
  });

  it('draws active meteors with zero per-frame gradient allocations once sprites are baked', () => {
    const prevDoc = globalThis.document;
    // Stub a minimal offscreen canvas factory so buildSpriteBank populates the cached sprite bank.
    (globalThis as { document?: unknown }).document = {
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => ({
          ...mockCtx(),
          translate: vi.fn(),
          rotate: vi.fn(),
          globalCompositeOperation: 'source-over',
        }),
      }),
    };
    try {
      const eng = new BackdropEngine({ effect: 'meteors', intensity: 'vivid', theme: 'midnight', variant: 'fullscreen' });
      eng.resize(1440, 900);
      // Advance until at least one shooting star is active.
      for (let i = 0; i < 6; i++) eng.step(0.1);
      const warmCtx = { ...mockCtx(), translate: vi.fn(), rotate: vi.fn() } as unknown as CanvasRenderingContext2D;
      eng.render(warmCtx);

      // Hot frame after sprite bank warmup must not allocate any CanvasGradient per meteor.
      const hotCtx = { ...mockCtx(), translate: vi.fn(), rotate: vi.fn() } as unknown as CanvasRenderingContext2D;
      eng.step(1 / 36);
      eng.render(hotCtx);
      expect((hotCtx.createLinearGradient as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
      expect((hotCtx.createRadialGradient as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
      expect((hotCtx.drawImage as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(20);
    } finally {
      if (prevDoc === undefined) delete (globalThis as { document?: unknown }).document;
      else (globalThis as { document?: unknown }).document = prevDoc;
    }
  });

  it('enforces configured FPS ceiling across 60Hz, 120Hz, 144Hz, and 240Hz refresh cadences', () => {
    const simulateFpsOverSeconds = (displayHz: number, targetFps: number, seconds = 10) => {
      const stepMs = 1000 / displayHz;
      const totalFrames = Math.round(displayHz * seconds);
      let lastRender = 0;
      let rendered = 0;
      for (let i = 1; i <= totalFrames; i++) {
        const t = i * stepMs;
        if (remainingFrameDelayMs(t, lastRender, targetFps) <= 0) {
          rendered++;
          lastRender = t;
        }
      }
      return rendered / seconds;
    };
    for (const hz of [60, 120, 144, 240]) {
      for (const fps of [12, 16, 18, 20, 24, 26, 28, 30, 32, 36, 38]) {
        expect(simulateFpsOverSeconds(hz, fps)).toBeLessThanOrEqual(fps + 0.01);
      }
    }
    expect(simulateFpsOverSeconds(60, 30)).toBeGreaterThanOrEqual(29.9);
    expect(simulateFpsOverSeconds(120, 30)).toBeGreaterThanOrEqual(29.9);
  });
});
