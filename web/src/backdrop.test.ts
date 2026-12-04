import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acquireBackdropOverlay,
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
  isBackdropOverlayOpen,
  parseBackdropEffect,
  parseBackdropIntensity,
  setBackdropEffect,
  setBackdropIntensity,
  setBackdropPreview,
} from './backdrop.ts';
import { BackdropEngine, collectUiLedges, focalAttenuation, quantizeFpsToRefresh, remainingFrameDelayMs, type SnowSoundEvent } from './backdropEngine.ts';
import {
  DEFAULT_BACKDROP_AUDIO_ENABLED,
  DEFAULT_BACKDROP_AUDIO_VOLUME,
  getBackdropAudioEnabled,
  getBackdropAudioVolume,
  setBackdropAudioEnabled,
  setBackdropAudioVolume,
  SnowSoundscape,
} from './ambientAudio.ts';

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
    expect(parseBackdropEffect('embers')).toBe('embers');
    expect(parseBackdropEffect('abyss')).toBe('abyss');
    expect(parseBackdropEffect('aurora')).toBe('abyss');
    expect(parseBackdropEffect('fireflies')).toBe('embers');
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
    setBackdropPreview('abyss');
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
        const ctx = { ...mockCtx(), translate: vi.fn(), rotate: vi.fn() } as unknown as CanvasRenderingContext2D;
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
    const abyss = new BackdropEngine({ effect: 'abyss', intensity: 'vivid', theme: 'midnight', variant: 'fullscreen' });
    expect(abyss.recommendedDpr(2)).toBeLessThan(1);
    expect(abyss.recommendedFps()).toBeLessThanOrEqual(22);

    const meteors = new BackdropEngine({ effect: 'meteors', intensity: 'balanced', theme: 'midnight', variant: 'fullscreen' });
    meteors.resize(1440, 900);
    expect(meteors.recommendedDpr(2)).toBe(1);
    // Calm lull before first meteor spawns runs at low fps, then ramps up once a meteor crosses.
    expect(meteors.recommendedFps()).toBeLessThanOrEqual(15);
    for (let i = 0; i < 4; i++) meteors.step(0.15);
    expect(meteors.recommendedFps()).toBeGreaterThanOrEqual(30);

    // Snow scales drawn particle count smoothly from low -> high while keeping FPS bounded.
    const countDraws = (intensity: 'subtle' | 'balanced' | 'vivid') => {
      const ctx = { ...mockCtx(), translate: vi.fn(), rotate: vi.fn() } as unknown as CanvasRenderingContext2D;
      const eng = new BackdropEngine({ effect: 'snow', intensity, theme: 'midnight', variant: 'fullscreen' });
      eng.resize(1440, 900);
      eng.step(0.05);
      eng.render(ctx);
      expect(eng.recommendedFps()).toBeLessThanOrEqual(30);
      return (ctx.fill as ReturnType<typeof vi.fn>).mock.calls.length + (ctx.drawImage as ReturnType<typeof vi.fn>).mock.calls.length;
    };
    const lowDraws = countDraws('subtle');
    const midDraws = countDraws('balanced');
    const highDraws = countDraws('vivid');
    expect(midDraws).toBeGreaterThan(lowDraws);
    expect(highDraws).toBeGreaterThan(midDraws);
    expect(highDraws).toBeLessThanOrEqual(290);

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

    // Rain striking supplied UI ledges spawns splash particles and eventually fires distant sheet lightning.
    const rain = new BackdropEngine({ effect: 'rain', intensity: 'vivid', theme: 'midnight', variant: 'fullscreen' });
    rain.setLedges([{ left: 0, right: 1440, y: 200 }]);
    rain.resize(1440, 900);
    let sawLightningFlash = false;
    for (let i = 0; i < 360; i++) {
      rain.step(1 / 30);
      const stepCtx = mockCtx();
      rain.render(stepCtx);
      if ((stepCtx.fillRect as ReturnType<typeof vi.fn>).mock.calls.length > 0) sawLightningFlash = true;
    }
    const rCtx = mockCtx();
    rain.render(rCtx);
    expect((rCtx.arc as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(0);
    expect(sawLightningFlash).toBe(true);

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

  it('quantizes target FPS cleanly to display refresh rate divisors and caps 2K/4K backing pixels', () => {
    expect(quantizeFpsToRefresh(24, 144)).toBeCloseTo(24, 4);
    expect(quantizeFpsToRefresh(30, 144)).toBeCloseTo(28.8, 4);
    expect(quantizeFpsToRefresh(30, 60)).toBeCloseTo(30, 4);
    expect(quantizeFpsToRefresh(24, 60)).toBeCloseTo(20, 4);

    const snow = new BackdropEngine({ effect: 'snow', intensity: 'vivid', theme: 'midnight', variant: 'fullscreen' });
    const dpr2k = snow.recommendedDpr(1.5, 2560, 1440);
    expect(Math.round(2560 * dpr2k) * Math.round(1440 * dpr2k)).toBeLessThanOrEqual(1_660_000);
    const dpr4k = snow.recommendedDpr(2, 3840, 2160);
    expect(Math.round(3840 * dpr4k) * Math.round(2160 * dpr4k)).toBeLessThanOrEqual(1_660_000);

    const embers = new BackdropEngine({ effect: 'embers', intensity: 'vivid', theme: 'midnight', variant: 'fullscreen' });
    const emb4k = embers.recommendedDpr(2, 3840, 2160);
    expect(Math.round(3840 * emb4k) * Math.round(2160 * emb4k)).toBeLessThanOrEqual(1_360_000);

    const abyss = new BackdropEngine({ effect: 'abyss', intensity: 'vivid', theme: 'midnight', variant: 'fullscreen' });
    expect(abyss.recommendedDpr(2, 2560, 1440)).toBeLessThanOrEqual(0.75);
  });

  it('invalidates offscreen snowdrift cache immediately when switching theme or intensity even under reducedMotion', () => {
    const prevDoc = globalThis.document;
    let driftBakes = 0;
    (globalThis as { document?: unknown }).document = {
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => ({
          ...mockCtx(),
          quadraticCurveTo: vi.fn(() => { driftBakes++; }),
          translate: vi.fn(),
          rotate: vi.fn(),
          globalCompositeOperation: 'source-over',
        }),
      }),
    };
    try {
      const snow = new BackdropEngine({ effect: 'snow', intensity: 'vivid', theme: 'midnight', variant: 'fullscreen', reducedMotion: true });
      snow.resize(1440, 900);
      const ctx = { ...mockCtx(), translate: vi.fn(), rotate: vi.fn() } as unknown as CanvasRenderingContext2D;
      snow.render(ctx);
      const firstBakes = driftBakes;
      expect(firstBakes).toBeGreaterThan(20);
      // Same config reuses cached snowdrift strip (0 new quadraticCurveTo calls).
      snow.render(ctx);
      expect(driftBakes).toBe(firstBakes);
      // Switching theme under reducedMotion must rebake immediately.
      snow.setConfig({ effect: 'snow', intensity: 'vivid', theme: 'obsidian', variant: 'fullscreen', reducedMotion: true });
      snow.render(ctx);
      expect(driftBakes).toBeGreaterThan(firstBakes);
      const afterTheme = driftBakes;
      // Switching intensity at same size must rebake immediately.
      snow.setConfig({ effect: 'snow', intensity: 'balanced', theme: 'obsidian', variant: 'fullscreen', reducedMotion: true });
      snow.render(ctx);
      expect(driftBakes).toBeGreaterThan(afterTheme);
    } finally {
      if (prevDoc === undefined) delete (globalThis as { document?: unknown }).document;
      else (globalThis as { document?: unknown }).document = prevDoc;
    }
  });

  it('keeps :root[data-backdrop] bound to committed effect during hover preview and tracks overlay refcount', () => {
    const prevDoc = globalThis.document;
    const dataset: Record<string, string | undefined> = {};
    (globalThis as { document?: unknown }).document = { documentElement: { dataset } };
    try {
      setBackdropEffect('meteors');
      expect(dataset.backdrop).toBe('meteors');
      setBackdropPreview('snow');
      // Hover preview must not mutate :root[data-backdrop] (prevents full-document style invalidation).
      expect(dataset.backdrop).toBe('meteors');
      expect(dataset.backdropPreview).toBe('snow');
      setBackdropPreview(null);
      expect(dataset.backdropPreview).toBeUndefined();

      expect(isBackdropOverlayOpen()).toBe(false);
      const r1 = acquireBackdropOverlay();
      const r2 = acquireBackdropOverlay();
      expect(isBackdropOverlayOpen()).toBe(true);
      r1();
      expect(isBackdropOverlayOpen()).toBe(true);
      r2();
      expect(isBackdropOverlayOpen()).toBe(false);
    } finally {
      if (prevDoc === undefined) delete (globalThis as { document?: unknown }).document;
      else (globalThis as { document?: unknown }).document = prevDoc;
    }
  });

  it('accumulates ledge snow veils, triggers gust & clump shedding events, and responds to pointer wake without per-frame gradient allocations', () => {
    const prevDoc = globalThis.document;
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
      const events: SnowSoundEvent[] = [];
      const snow = new BackdropEngine({ effect: 'snow', intensity: 'vivid', theme: 'midnight', variant: 'fullscreen' });
      snow.setSnowEventListener((ev) => events.push(ev));
      snow.setLedges([
        { left: 20, right: 320, y: 120 },
        { left: 340, right: 1380, y: 52 },
      ]);
      snow.resize(1440, 900);

      // Exercise pointer wake sweep + hover dwell + 24 seconds of snow aerodynamics and ledge shedding
      snow.setPointer(720, 420, 260, -40, true);
      for (let i = 0; i < 600; i++) {
        if (i === 20) snow.setPointer(720, 420, 0, 0, true);
        snow.step(1 / 25);
      }
      expect(events.some((e) => e.type === 'gust')).toBe(true);
      expect(events.some((e) => e.type === 'clump')).toBe(true);

      // Warmup frame bakes sprites & static warm streetlamp glow offscreen; hot frame allocates 0 gradients.
      const warmCtx = { ...mockCtx(), translate: vi.fn(), rotate: vi.fn() } as unknown as CanvasRenderingContext2D;
      snow.render(warmCtx);
      const hotCtx = { ...mockCtx(), translate: vi.fn(), rotate: vi.fn() } as unknown as CanvasRenderingContext2D;
      snow.step(1 / 28);
      snow.render(hotCtx);
      expect((hotCtx.createLinearGradient as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
      expect((hotCtx.createRadialGradient as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
      expect((hotCtx.drawImage as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(80);
    } finally {
      if (prevDoc === undefined) delete (globalThis as { document?: unknown }).document;
      else (globalThis as { document?: unknown }).document = prevDoc;
    }
  });

  it('keeps winter snow soundscape muted by default and safely syncs audio state', () => {
    expect(DEFAULT_BACKDROP_AUDIO_ENABLED).toBe(false);
    expect(DEFAULT_BACKDROP_AUDIO_VOLUME).toBeGreaterThan(0.1);
    setBackdropAudioEnabled(false);
    expect(getBackdropAudioEnabled()).toBe(false);
    setBackdropAudioEnabled(true);
    expect(getBackdropAudioEnabled()).toBe(true);
    setBackdropAudioEnabled(false);

    setBackdropAudioVolume(0.65);
    expect(getBackdropAudioVolume()).toBeCloseTo(0.65, 2);
    setBackdropAudioVolume(DEFAULT_BACKDROP_AUDIO_VOLUME);

    // Soundscape stays inert safely in non-browser/no-AudioContext environments
    const scape = new SnowSoundscape();
    scape.sync('snow', 'vivid', true, true);
    scape.handleSnowEvent({ type: 'clump', intensity: 0.7, xRatio: 0.5 });
    scape.sync('rain', 'vivid', true, true);
    expect(scape.isRunning()).toBe(false);
    scape.dispose();
  });

  it('prunes settled snow and ledge caps when ledges move or disappear and reports ledge changes accurately', () => {
    const snow = new BackdropEngine({ effect: 'snow', intensity: 'vivid', theme: 'midnight', variant: 'fullscreen' });
    snow.resize(1440, 900);
    // Narrow ledges (< 28px) are filtered out so ledge and snowLedgeCap indices stay 1:1 aligned.
    expect(snow.setLedges([
      { left: 0, right: 1440, y: 40 },
      { left: 320, right: 1420, y: 56 },
      { left: 10, right: 20, y: 100 },
    ])).toBe(true);
    // Identical ledges within <1px tolerance report unchanged.
    expect(snow.setLedges([
      { left: 0, right: 1440, y: 40.4 },
      { left: 320.2, right: 1420, y: 56 },
    ])).toBe(false);

    // Step so flakes land and settle along the second ledge (y=56).
    for (let i = 0; i < 180; i++) snow.step(1 / 25);
    const beforeCtx = mockCtx();
    snow.render(beforeCtx);
    const hadSettledAt56 = (beforeCtx.ellipse as ReturnType<typeof vi.fn>).mock.calls.some(
      (args) => Math.abs((args[1] as number) - 55) <= 4,
    );
    expect(hadSettledAt56).toBe(true);

    // Removing the pane ledge (e.g. switching to Settings view) must immediately prune old settled snow & caps.
    expect(snow.setLedges([{ left: 0, right: 1440, y: 40 }])).toBe(true);
    const afterCtx = mockCtx();
    snow.render(afterCtx);
    const staleSettledAt56 = (afterCtx.ellipse as ReturnType<typeof vi.fn>).mock.calls.some(
      (args) => Math.abs((args[1] as number) - 55) <= 4,
    );
    const staleCapAt56 = (afterCtx.moveTo as ReturnType<typeof vi.fn>).mock.calls.some(
      (args) => Math.abs((args[1] as number) - 56.5) <= 2,
    );
    expect(staleSettledAt56).toBe(false);
    expect(staleCapAt56).toBe(false);
  });

  it('collectUiLedges excludes scrolling sidebar project cards and hidden panes while keeping stable topbar and pane roofs', () => {
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    const makeEl = (rect: { left: number; right: number; top: number; bottom: number; width: number; height: number }) => ({
      getBoundingClientRect: () => rect,
    });
    const topbar = makeEl({ left: 0, right: 1440, top: 0, bottom: 40, width: 1440, height: 40 });
    const visiblePane = makeEl({ left: 280, right: 1432, top: 48, bottom: 852, width: 1152, height: 804 });
    const hiddenPane = makeEl({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 });
    const sidebarCardInSearch = makeEl({ left: 8, right: 264, top: 64, bottom: 180, width: 256, height: 116 });
    const sidebarCardVisible = makeEl({ left: 8, right: 264, top: 220, bottom: 340, width: 256, height: 120 });

    (globalThis as { window?: unknown }).window = { innerWidth: 1440, innerHeight: 860 };
    (globalThis as { document?: unknown }).document = {
      querySelector: (sel: string) => (sel === '.topbar' ? topbar : null),
      querySelectorAll: (sel: string) => {
        if (sel === '.pane, .inspector') return [visiblePane, hiddenPane];
        if (sel === '.side-list .group') return [sidebarCardInSearch, sidebarCardVisible];
        return [];
      },
    };
    try {
      const ledges = collectUiLedges();
      expect(ledges).toEqual([
        { left: 0, right: 1440, y: 40 },
        { left: 280, right: 1432, y: 48 },
      ]);
    } finally {
      if (prevDoc === undefined) delete (globalThis as { document?: unknown }).document;
      else (globalThis as { document?: unknown }).document = prevDoc;
      if (prevWin === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = prevWin;
    }
  });
});
