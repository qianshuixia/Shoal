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
import { BackdropEngine, focalAttenuation } from './backdropEngine.ts';

function mockCtx() {
  const grad = { addColorStop: vi.fn() };
  return {
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    beginPath: vi.fn(),
    closePath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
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
    expect(parseBackdropEffect('snow')).toBe('snow');
    expect(parseBackdropEffect('none')).toBe('none');
    expect(parseBackdropEffect('invalid-fx')).toBe(DEFAULT_BACKDROP_EFFECT);
    expect(parseBackdropEffect(null)).toBe(DEFAULT_BACKDROP_EFFECT);

    expect(parseBackdropIntensity('subtle')).toBe('subtle');
    expect(parseBackdropIntensity('vivid')).toBe('vivid');
    expect(parseBackdropIntensity('extreme')).toBe(DEFAULT_BACKDROP_INTENSITY);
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

  it('caps fullscreen DPR and adapts frame cadence per preset and meteor activity', () => {
    const aurora = new BackdropEngine({ effect: 'aurora', intensity: 'balanced', theme: 'midnight', variant: 'fullscreen' });
    expect(aurora.recommendedDpr(2)).toBeLessThan(1);
    expect(aurora.recommendedFps()).toBeLessThanOrEqual(20);

    const meteors = new BackdropEngine({ effect: 'meteors', intensity: 'balanced', theme: 'midnight', variant: 'fullscreen' });
    meteors.resize(1440, 900);
    expect(meteors.recommendedDpr(2)).toBe(1);
    // Calm lull before first meteor spawns runs at low fps, then ramps up once a meteor crosses.
    expect(meteors.recommendedFps()).toBeLessThanOrEqual(15);
    for (let i = 0; i < 4; i++) meteors.step(0.15);
    expect(meteors.recommendedFps()).toBeGreaterThanOrEqual(30);
  });
});
