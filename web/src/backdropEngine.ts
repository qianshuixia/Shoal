import type { BackdropEffect, BackdropIntensity } from './backdrop.ts';
import { intensityMultiplier } from './backdrop.ts';
import type { UiTheme } from './theme.ts';

export type BackdropVariant = 'fullscreen' | 'preview';

export interface BackdropRenderConfig {
  effect: BackdropEffect;
  intensity: BackdropIntensity;
  theme: UiTheme;
  variant: BackdropVariant;
  reducedMotion?: boolean;
}

type Rgb = readonly [number, number, number];

interface ThemePalette {
  // Subtle top zenith wash for meteors / night depth
  zenithGlow: Rgb;
  stars: readonly Rgb[];
  meteorHead: Rgb;
  meteorTail: Rgb;
  snow: readonly Rgb[];
  auroraBands: readonly Rgb[];
  auroraScale: number;
  fireflies: readonly Rgb[];
  rainStreak: Rgb;
  rainHighlight: Rgb;
  rainRipple: Rgb;
}

const PALETTES: Record<UiTheme, ThemePalette> = {
  midnight: {
    zenithGlow: [92, 134, 245],
    stars: [
      [219, 234, 254],
      [186, 214, 255],
      [226, 232, 240],
      [196, 181, 253],
    ],
    meteorHead: [244, 249, 255],
    meteorTail: [147, 197, 253],
    snow: [
      [226, 238, 255],
      [202, 222, 252],
      [240, 246, 255],
    ],
    auroraBands: [
      [56, 189, 248],  // glacier cyan
      [52, 211, 153],  // boreal emerald
      [129, 140, 248], // deep indigo-violet
      [96, 165, 250],  // midnight sky blue
    ],
    auroraScale: 1.0,
    fireflies: [
      [253, 230, 138], // soft amber
      [252, 211, 77],  // warm gold
      [167, 243, 208], // pale mint
      [254, 243, 199], // moon cream
    ],
    rainStreak: [165, 206, 250],
    rainHighlight: [219, 238, 255],
    rainRipple: [148, 194, 245],
  },
  obsidian: {
    zenithGlow: [148, 163, 184],
    stars: [
      [241, 245, 249],
      [203, 213, 225],
      [226, 232, 240],
      [186, 200, 218],
    ],
    meteorHead: [248, 250, 252],
    meteorTail: [186, 205, 228],
    snow: [
      [238, 242, 247],
      [212, 218, 228],
      [246, 248, 252],
    ],
    auroraBands: [
      [94, 234, 212],  // muted mist teal
      [147, 197, 253], // silver blue
      [165, 180, 252], // faint slate violet
      [148, 163, 184], // moonlit haze
    ],
    auroraScale: 0.86,
    fireflies: [
      [254, 240, 138], // champagne gold
      [251, 191, 36],  // muted amber
      [187, 247, 208], // soft sage
      [245, 245, 244], // warm pearl
    ],
    rainStreak: [190, 204, 222],
    rainHighlight: [232, 238, 246],
    rainRipple: [176, 190, 208],
  },
};

function rgb(c: Rgb): string {
  return `rgb(${c[0]},${c[1]},${c[2]})`;
}

function rgba(c: Rgb, a: number): string {
  const clamped = Math.max(0, Math.min(1, a));
  return `rgba(${c[0]},${c[1]},${c[2]},${clamped.toFixed(4)})`;
}

// Precomputed constant CSS rgb() strings per theme so hot render loops never allocate rgba() strings.
interface PaletteStrings {
  stars: readonly string[];
  snow: readonly string[];
  fireflies: readonly string[];
  rainStreak: string;
  rainHighlight: string;
  rainRipple: string;
}

const PALETTE_STRINGS: Record<UiTheme, PaletteStrings> = {
  midnight: {
    stars: PALETTES.midnight.stars.map(rgb),
    snow: PALETTES.midnight.snow.map(rgb),
    fireflies: PALETTES.midnight.fireflies.map(rgb),
    rainStreak: rgb(PALETTES.midnight.rainStreak),
    rainHighlight: rgb(PALETTES.midnight.rainHighlight),
    rainRipple: rgb(PALETTES.midnight.rainRipple),
  },
  obsidian: {
    stars: PALETTES.obsidian.stars.map(rgb),
    snow: PALETTES.obsidian.snow.map(rgb),
    fireflies: PALETTES.obsidian.fireflies.map(rgb),
    rainStreak: rgb(PALETTES.obsidian.rainStreak),
    rainHighlight: rgb(PALETTES.obsidian.rainHighlight),
    rainRipple: rgb(PALETTES.obsidian.rainRipple),
  },
};

// Fast deterministic PRNG (Mulberry32) so particle layouts look balanced from frame 1.
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

// Gentle focal softening in fullscreen mode: keeps the center reading region slightly calmer
// while letting margins, headers, and idle corners breathe — never a hard cutout.
export function focalAttenuation(x: number, y: number, w: number, h: number, variant: BackdropVariant): number {
  if (variant === 'preview' || w <= 0 || h <= 0) return 1;
  const nx = (x / w - 0.56) / 0.42;
  const ny = (y / h - 0.52) / 0.44;
  const d2 = nx * nx + ny * ny;
  if (d2 >= 1) return 1;
  // Smooth cosine falloff: center reads at 0.80, edges stay at 1.00.
  const t = 1 - d2;
  return 1 - 0.2 * t * t;
}

interface StarParticle {
  x: number;
  y: number;
  r: number;
  baseAlpha: number;
  atten: number;
  twinkleSpeed: number;
  phase: number;
  colorIdx: number;
  cross: boolean;
}

interface MeteorBolt {
  x: number;
  y: number;
  vx: number;
  vy: number;
  length: number;
  width: number;
  age: number;
  duration: number;
  peakAlpha: number;
}

interface SnowFlake {
  x: number;
  y: number;
  layer: 0 | 1 | 2; // 0 far, 1 mid, 2 near bokeh
  r: number;
  vy: number;
  driftAmp: number;
  driftFreq: number;
  phase: number;
  alpha: number;
  colorIdx: number;
}

interface AuroraRibbon {
  yRatio: number;
  heightRatio: number;
  ampRatio: number;
  freq1: number;
  freq2: number;
  speed1: number;
  speed2: number;
  phase1: number;
  phase2: number;
  alpha: number;
  colorIdx: number;
  xCenter: number;
  xSpan: number;
}

interface FireflyOrb {
  x: number;
  y: number;
  vx: number;
  vy: number;
  angle: number;
  turnSpeed: number;
  speed: number;
  r: number;
  glowR: number;
  pulseSpeed: number;
  phase: number;
  colorIdx: number;
}

interface RainStreak {
  x: number;
  y: number;
  layer: 0 | 1; // 0 distant, 1 nearer
  len: number;
  speed: number;
  width: number;
  alpha: number;
}

interface RainRipple {
  x: number;
  y: number;
  age: number;
  duration: number;
  maxRx: number;
  alpha: number;
}

interface SpriteBank {
  theme: UiTheme;
  zenithWash: HTMLCanvasElement | null;
  starDot: HTMLCanvasElement[];
  starCross: HTMLCanvasElement[];
  meteorHeadHalo: HTMLCanvasElement | null;
  snowCrisp: HTMLCanvasElement[];
  snowSoft: HTMLCanvasElement[];
  fireflyGlow: HTMLCanvasElement[];
  auroraPuff: HTMLCanvasElement[];
  rainFar: HTMLCanvasElement | null;
  rainNear: HTMLCanvasElement | null;
}

// Shared sprite bank cache per theme across fullscreen + preview instances.
const SHARED_SPRITES: Partial<Record<UiTheme, SpriteBank | null>> = {};

function makeRadialSprite(size: number, stops: readonly [number, string][]): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  const half = size / 2;
  const grad = ctx.createRadialGradient(half, half, 0, half, half, half);
  for (const [offset, color] of stops) grad.addColorStop(offset, color);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);
  return c;
}

function makeStarCrossSprite(col: Rgb): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  const size = 24;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  const half = size / 2;
  // Crisp star core
  ctx.fillStyle = rgb(col);
  ctx.beginPath();
  ctx.arc(half, half, 3, 0, Math.PI * 2);
  ctx.fill();
  // Soft 4-point diffraction cross
  ctx.strokeStyle = rgba(col, 0.38);
  ctx.lineWidth = 1.6;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(2, half);
  ctx.lineTo(size - 2, half);
  ctx.moveTo(half, 2);
  ctx.lineTo(half, size - 2);
  ctx.stroke();
  return c;
}

function makeRainStreakSprite(streakCol: Rgb, tipCol: Rgb, widthPx: number): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  // Pre-bake the -0.19 diagonal slant so renderRain draws each streak with a single drawImage() instead of creating a LinearGradient per drop.
  const w = 24;
  const h = 64;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  const x1 = w - 4;
  const y1 = 2;
  const len = h - 4;
  const x2 = x1 + len * -0.19;
  const y2 = y1 + len;
  const grad = ctx.createLinearGradient(x1, y1, x2, y2);
  grad.addColorStop(0, rgba(streakCol, 0));
  grad.addColorStop(0.55, rgba(streakCol, 0.72));
  grad.addColorStop(1, rgba(tipCol, 1));
  ctx.strokeStyle = grad;
  ctx.lineWidth = widthPx;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
  return c;
}

function buildSpriteBank(theme: UiTheme): SpriteBank | null {
  if (typeof document === 'undefined') return null;
  const pal = PALETTES[theme];

  const zenithWash = makeRadialSprite(96, [
    [0, rgba(pal.zenithGlow, 1)],
    [0.55, rgba(pal.zenithGlow, 0.36)],
    [1, rgba(pal.zenithGlow, 0)],
  ]);

  const starDot: HTMLCanvasElement[] = [];
  const starCross: HTMLCanvasElement[] = [];
  for (const col of pal.stars) {
    const dot = makeRadialSprite(12, [
      [0, rgba(col, 1)],
      [0.55, rgba(col, 0.82)],
      [1, rgba(col, 0)],
    ]);
    if (dot) starDot.push(dot);
    const cross = makeStarCrossSprite(col);
    if (cross) starCross.push(cross);
  }

  const meteorHeadHalo = makeRadialSprite(32, [
    [0, rgba(pal.meteorHead, 0.92)],
    [0.42, rgba(pal.meteorTail, 0.3)],
    [1, rgba(pal.meteorTail, 0)],
  ]);

  const snowCrisp: HTMLCanvasElement[] = [];
  const snowSoft: HTMLCanvasElement[] = [];
  for (const col of pal.snow) {
    const crisp = makeRadialSprite(12, [
      [0, rgba(col, 1)],
      [0.65, rgba(col, 0.85)],
      [1, rgba(col, 0)],
    ]);
    if (crisp) snowCrisp.push(crisp);
    const s = makeRadialSprite(32, [
      [0, rgba(col, 0.96)],
      [0.36, rgba(col, 0.56)],
      [0.72, rgba(col, 0.16)],
      [1, rgba(col, 0)],
    ]);
    if (s) snowSoft.push(s);
  }

  const fireflyGlow: HTMLCanvasElement[] = [];
  for (const col of pal.fireflies) {
    const s = makeRadialSprite(64, [
      [0, 'rgba(255,253,242,0.98)'],
      [0.14, rgba(col, 0.9)],
      [0.36, rgba(col, 0.34)],
      [0.68, rgba(col, 0.08)],
      [1, rgba(col, 0)],
    ]);
    if (s) fireflyGlow.push(s);
  }

  // Smooth Gaussian-like radial puff stamped along sinusoidal aurora paths for 100% hard-edge-free curtains.
  const auroraPuff: HTMLCanvasElement[] = [];
  for (const col of pal.auroraBands) {
    const s = makeRadialSprite(128, [
      [0, rgba(col, 0.9)],
      [0.24, rgba(col, 0.58)],
      [0.52, rgba(col, 0.24)],
      [0.78, rgba(col, 0.06)],
      [1, rgba(col, 0)],
    ]);
    if (s) auroraPuff.push(s);
  }

  const rainFar = makeRainStreakSprite(pal.rainStreak, pal.rainStreak, 1.5);
  const rainNear = makeRainStreakSprite(pal.rainStreak, pal.rainHighlight, 2.1);

  if (!snowSoft.length || !fireflyGlow.length || !auroraPuff.length) return null;
  return {
    theme,
    zenithWash,
    starDot,
    starCross,
    meteorHeadHalo,
    snowCrisp,
    snowSoft,
    fireflyGlow,
    auroraPuff,
    rainFar,
    rainNear,
  };
}

export class BackdropEngine {
  private width = 0;
  private height = 0;
  private elapsed = 0;
  private config: BackdropRenderConfig;
  private rng = mulberry32(0x5a7f319d);
  private sprites: SpriteBank | null = null;

  private stars: StarParticle[] = [];
  private meteors: MeteorBolt[] = [];
  private nextMeteorIn = 0.6;
  private snow: SnowFlake[] = [];
  private ribbons: AuroraRibbon[] = [];
  private auroraStars: StarParticle[] = [];
  private fireflies: FireflyOrb[] = [];
  private rain: RainStreak[] = [];
  private ripples: RainRipple[] = [];
  private nextRippleIn = 0.4;

  constructor(initial: BackdropRenderConfig) {
    this.config = { ...initial };
  }

  public getConfig(): BackdropRenderConfig {
    return this.config;
  }

  public setConfig(next: BackdropRenderConfig): void {
    const effectChanged = next.effect !== this.config.effect;
    const variantChanged = next.variant !== this.config.variant;
    const themeChanged = next.theme !== this.config.theme;
    this.config = { ...next };
    if (themeChanged) this.sprites = null;
    if ((effectChanged || variantChanged) && this.width > 0 && this.height > 0) {
      this.rebuildScene();
    }
  }

  // Adaptive internal canvas scale: keeps ambient layers soft and crisp while avoiding 4K/2x pixel overfill.
  public recommendedDpr(deviceDpr: number): number {
    const dpr = Math.max(1, deviceDpr || 1);
    if (this.config.variant === 'preview') return Math.min(dpr, 1.5);
    if (this.config.effect === 'aurora') return 0.4;
    return 1;
  }

  // Adaptive frame cadence per preset: smooth during active sweeps, low-CPU during calm ambient intervals.
  public recommendedFps(): number {
    if (this.config.effect === 'none' || this.config.reducedMotion) return 0;
    const isPreview = this.config.variant === 'preview';
    switch (this.config.effect) {
      case 'meteors':
        // High fluidity while a shooting star is crossing; calm 12fps during twinkling-only lulls (~70% of the time).
        if (this.meteors.length > 0 || this.nextMeteorIn <= 0.12) return 36;
        return isPreview ? 24 : 12;
      case 'aurora':
        return isPreview ? 24 : 18;
      case 'fireflies':
        return isPreview ? 28 : 24;
      case 'snow':
        return isPreview ? 28 : 24;
      case 'rain':
        return 30;
    }
  }

  public resize(width: number, height: number): void {
    const w = Math.max(1, Math.round(width));
    const h = Math.max(1, Math.round(height));
    if (w === this.width && h === this.height && this.hasSceneForCurrentEffect()) return;
    this.width = w;
    this.height = h;
    this.rebuildScene();
  }

  private hasSceneForCurrentEffect(): boolean {
    switch (this.config.effect) {
      case 'none': return true;
      case 'meteors': return this.stars.length > 0;
      case 'snow': return this.snow.length > 0;
      case 'aurora': return this.ribbons.length > 0;
      case 'fireflies': return this.fireflies.length > 0;
      case 'rain': return this.rain.length > 0;
    }
  }

  private ensureSprites(): SpriteBank | null {
    if (!this.sprites || this.sprites.theme !== this.config.theme) {
      const theme = this.config.theme;
      if (!(theme in SHARED_SPRITES)) {
        SHARED_SPRITES[theme] = buildSpriteBank(theme);
      }
      this.sprites = SHARED_SPRITES[theme] ?? null;
    }
    return this.sprites;
  }

  private rebuildScene(): void {
    const { effect, variant } = this.config;
    const w = this.width;
    const h = this.height;
    const area = w * h;
    // Stable seed per effect + variant so previews look curated immediately.
    const seedMap: Record<BackdropEffect, number> = {
      none: 1,
      meteors: 0x1e7e0a11,
      snow: 0x50c01d23,
      aurora: 0xa0202a45,
      fireflies: 0xf12ef167,
      rain: 0x2a14d289,
    };
    this.rng = mulberry32(seedMap[effect] ^ (variant === 'preview' ? 0x9e3779b9 : 0));
    this.elapsed = 0;

    this.stars = [];
    this.meteors = [];
    this.snow = [];
    this.ribbons = [];
    this.auroraStars = [];
    this.fireflies = [];
    this.rain = [];
    this.ripples = [];

    if (effect === 'none') return;

    if (effect === 'meteors') {
      const starCount = variant === 'preview'
        ? clamp(Math.round(area / 2800), 24, 56)
        : clamp(Math.round(area / 16500), 54, 105);
      for (let i = 0; i < starCount; i++) {
        const bright = this.rng() < 0.16;
        const sx = this.rng() * w;
        const sy = this.rng() * h * (variant === 'preview' ? 1 : 0.94);
        this.stars.push({
          x: sx,
          y: sy,
          r: bright ? 1.15 + this.rng() * 0.5 : 0.6 + this.rng() * 0.68,
          baseAlpha: bright ? 0.36 + this.rng() * 0.18 : 0.16 + this.rng() * 0.2,
          atten: focalAttenuation(sx, sy, w, h, variant),
          twinkleSpeed: 0.55 + this.rng() * 1.15,
          phase: this.rng() * Math.PI * 2,
          colorIdx: Math.floor(this.rng() * 4),
          cross: bright && this.rng() < 0.62,
        });
      }
      if (this.config.reducedMotion) {
        // One poised signature meteor in static reduced-motion snapshot.
        this.meteors.push(this.createMeteor(true));
      } else {
        // Trigger an inviting first meteor quickly so user immediately sees it on select/preview.
        this.nextMeteorIn = variant === 'preview' ? 0.16 : 0.45;
      }
      return;
    }

    if (effect === 'snow') {
      const count = variant === 'preview'
        ? clamp(Math.round(area / 2100), 30, 68)
        : clamp(Math.round(area / 14500), 58, 102);
      const scale = variant === 'preview' ? 0.88 : 1;
      for (let i = 0; i < count; i++) {
        const p = this.rng();
        const layer: 0 | 1 | 2 = p < 0.44 ? 0 : p < 0.84 ? 1 : 2;
        const r = layer === 0
          ? (0.8 + this.rng() * 0.48) * scale
          : layer === 1
            ? (1.45 + this.rng() * 0.8) * scale
            : (2.8 + this.rng() * 1.45) * scale;
        const vy = layer === 0
          ? 14 + this.rng() * 9
          : layer === 1
            ? 24 + this.rng() * 12
            : 36 + this.rng() * 14;
        const alpha = layer === 0
          ? 0.18 + this.rng() * 0.12
          : layer === 1
            ? 0.30 + this.rng() * 0.16
            : 0.20 + this.rng() * 0.12;
        this.snow.push({
          x: this.rng() * w,
          y: this.rng() * h,
          layer,
          r,
          vy: variant === 'preview' ? vy * 0.82 : vy,
          driftAmp: layer === 0 ? 5 + this.rng() * 5 : layer === 1 ? 9 + this.rng() * 9 : 14 + this.rng() * 10,
          driftFreq: 0.35 + this.rng() * 0.55,
          phase: this.rng() * Math.PI * 2,
          alpha,
          colorIdx: Math.floor(this.rng() * 3),
        });
      }
      return;
    }

    if (effect === 'aurora') {
      this.ribbons = [
        {
          yRatio: 0.16,
          heightRatio: 0.42,
          ampRatio: 0.06,
          freq1: 1.4,
          freq2: 2.6,
          speed1: 0.18,
          speed2: -0.11,
          phase1: 0.4,
          phase2: 1.9,
          alpha: 0.056,
          colorIdx: 0,
          xCenter: 0.34,
          xSpan: 0.72,
        },
        {
          yRatio: 0.22,
          heightRatio: 0.44,
          ampRatio: 0.065,
          freq1: 1.2,
          freq2: 2.3,
          speed1: -0.14,
          speed2: 0.09,
          phase1: 2.1,
          phase2: 0.7,
          alpha: 0.048,
          colorIdx: 1,
          xCenter: 0.68,
          xSpan: 0.68,
        },
        {
          yRatio: 0.12,
          heightRatio: 0.38,
          ampRatio: 0.05,
          freq1: 1.7,
          freq2: 3.1,
          speed1: 0.12,
          speed2: 0.16,
          phase1: 4.0,
          phase2: 3.1,
          alpha: 0.044,
          colorIdx: 2,
          xCenter: 0.52,
          xSpan: 0.82,
        },
      ];
      const starCount = variant === 'preview' ? 20 : clamp(Math.round(area / 36000), 26, 48);
      for (let i = 0; i < starCount; i++) {
        this.auroraStars.push({
          x: this.rng() * w,
          y: this.rng() * h * 0.72,
          r: 0.55 + this.rng() * 0.58,
          baseAlpha: 0.11 + this.rng() * 0.16,
          atten: 1,
          twinkleSpeed: 0.45 + this.rng() * 0.8,
          phase: this.rng() * Math.PI * 2,
          colorIdx: Math.floor(this.rng() * 4),
          cross: false,
        });
      }
      return;
    }

    if (effect === 'fireflies') {
      const count = variant === 'preview'
        ? clamp(Math.round(area / 4600), 14, 26)
        : clamp(Math.round(area / 33000), 28, 44);
      for (let i = 0; i < count; i++) {
        // Mildly bias initial positions toward periphery in fullscreen mode so margins feel lush.
        let x = this.rng() * w;
        let y = this.rng() * h;
        if (variant === 'fullscreen' && i % 3 !== 0) {
          const edge = this.rng();
          if (edge < 0.35) x = this.rng() < 0.5 ? this.rng() * w * 0.3 : w * (0.7 + this.rng() * 0.3);
          else if (edge < 0.7) y = this.rng() < 0.5 ? this.rng() * h * 0.3 : h * (0.7 + this.rng() * 0.3);
        }
        const angle = this.rng() * Math.PI * 2;
        const speed = (variant === 'preview' ? 11 : 13) + this.rng() * 14;
        const r = (variant === 'preview' ? 1.25 : 1.45) + this.rng() * 0.95;
        this.fireflies.push({
          x,
          y,
          vx: Math.cos(angle) * speed,
          vy: Math.sin(angle) * speed,
          angle,
          turnSpeed: (this.rng() - 0.5) * 0.9,
          speed,
          r,
          glowR: r * (5.6 + this.rng() * 2.8),
          pulseSpeed: 0.7 + this.rng() * 0.95,
          phase: this.rng() * Math.PI * 2,
          colorIdx: Math.floor(this.rng() * 4),
        });
      }
      return;
    }

    if (effect === 'rain') {
      const count = variant === 'preview'
        ? clamp(Math.round(area / 2300), 28, 60)
        : clamp(Math.round(area / 16000), 56, 94);
      const lenScale = variant === 'preview' ? 0.66 : 1;
      const spdScale = variant === 'preview' ? 0.72 : 1;
      for (let i = 0; i < count; i++) {
        const layer: 0 | 1 = this.rng() < 0.55 ? 0 : 1;
        this.rain.push({
          x: this.rng() * (w + h * 0.24),
          y: this.rng() * h,
          layer,
          len: (layer === 0 ? 20 + this.rng() * 14 : 32 + this.rng() * 20) * lenScale,
          speed: (layer === 0 ? 250 + this.rng() * 80 : 370 + this.rng() * 120) * spdScale,
          width: layer === 0 ? 0.75 : 1.05,
          alpha: layer === 0 ? 0.11 + this.rng() * 0.07 : 0.19 + this.rng() * 0.1,
        });
      }
      if (this.config.reducedMotion) {
        this.ripples.push({
          x: w * 0.26,
          y: h * 0.86,
          age: 0.42,
          duration: 1.2,
          maxRx: variant === 'preview' ? 14 : 26,
          alpha: 0.28,
        });
        this.ripples.push({
          x: w * 0.74,
          y: h * 0.91,
          age: 0.25,
          duration: 1.2,
          maxRx: variant === 'preview' ? 12 : 22,
          alpha: 0.3,
        });
      } else {
        // Seed 2 subtle initial ripples so rain feels alive from frame 1.
        this.ripples.push({
          x: w * 0.32,
          y: h * 0.88,
          age: 0.35,
          duration: 1.25,
          maxRx: variant === 'preview' ? 14 : 26,
          alpha: 0.26,
        });
        this.ripples.push({
          x: w * 0.72,
          y: h * 0.82,
          age: 0.12,
          duration: 1.15,
          maxRx: variant === 'preview' ? 12 : 22,
          alpha: 0.28,
        });
        this.nextRippleIn = 0.22;
      }
    }
  }

  private createMeteor(staticPose = false): MeteorBolt {
    const w = this.width;
    const h = this.height;
    const isPreview = this.config.variant === 'preview';
    // Diagonal 25°..35° top-right toward bottom-left for graceful eye sweep.
    const angleDeg = 25 + this.rng() * 10;
    const rad = (angleDeg * Math.PI) / 180;
    const speed = isPreview ? 235 + this.rng() * 120 : 440 + this.rng() * 210;
    const vx = -Math.cos(rad) * speed;
    const vy = Math.sin(rad) * speed;
    const duration = isPreview ? 0.78 + this.rng() * 0.35 : 1.15 + this.rng() * 0.55;
    const length = isPreview ? 68 + this.rng() * 48 : 155 + this.rng() * 105;
    const startX = staticPose ? w * 0.74 : w * (0.34 + this.rng() * 0.74);
    const startY = staticPose ? h * 0.18 : -14 + this.rng() * h * 0.34;
    const age = staticPose ? duration * 0.42 : 0;
    return {
      x: startX + vx * age,
      y: startY + vy * age,
      vx,
      vy,
      length,
      width: isPreview ? 1.2 : 1.35 + this.rng() * 0.5,
      age,
      duration,
      peakAlpha: 0.66 + this.rng() * 0.2,
    };
  }

  public step(dtSec: number): void {
    if (this.config.effect === 'none' || this.config.reducedMotion) return;
    // Allow up to 0.16s per step so throttled low-fps cadences (8-12fps) keep true real-time velocity.
    const dt = clamp(dtSec, 0, 0.16);
    this.elapsed += dt;
    const w = this.width;
    const h = this.height;
    const isPreview = this.config.variant === 'preview';

    if (this.config.effect === 'meteors') {
      this.nextMeteorIn -= dt;
      const maxActive = 2;
      if (this.nextMeteorIn <= 0 && this.meteors.length < maxActive) {
        this.meteors.push(this.createMeteor(false));
        this.nextMeteorIn = isPreview
          ? 0.95 + this.rng() * 1.1
          : 2.0 + this.rng() * 2.8;
      }
      for (let i = this.meteors.length - 1; i >= 0; i--) {
        const m = this.meteors[i];
        m.age += dt;
        m.x += m.vx * dt;
        m.y += m.vy * dt;
        if (m.age >= m.duration || m.x < -m.length - 40 || m.y > h + m.length + 40) {
          this.meteors.splice(i, 1);
        }
      }
      return;
    }

    if (this.config.effect === 'snow') {
      const globalWind = 7 + Math.sin(this.elapsed * 0.18) * 6;
      for (const f of this.snow) {
        const layerWind = f.layer === 0 ? 0.55 : f.layer === 1 ? 0.9 : 1.25;
        const sway = Math.sin(this.elapsed * f.driftFreq + f.phase) * f.driftAmp * 0.45;
        f.x += (globalWind * layerWind + sway) * dt;
        f.y += f.vy * dt;
        if (f.y > h + f.r * 2 + 4) {
          f.y = -f.r * 2 - 2;
          f.x = this.rng() * w;
        }
        if (f.x > w + f.r * 2 + 6) f.x = -f.r * 2 - 4;
        else if (f.x < -f.r * 2 - 6) f.x = w + f.r * 2 + 4;
      }
      return;
    }

    if (this.config.effect === 'fireflies') {
      const pad = 28;
      for (const orb of this.fireflies) {
        orb.turnSpeed += (this.rng() - 0.5) * 1.1 * dt;
        orb.turnSpeed = clamp(orb.turnSpeed, -0.75, 0.75);
        orb.angle += orb.turnSpeed * dt;
        orb.vx = Math.cos(orb.angle) * orb.speed;
        orb.vy = Math.sin(orb.angle) * orb.speed;
        orb.x += orb.vx * dt;
        orb.y += orb.vy * dt;
        if (orb.x < -pad) orb.x = w + pad;
        else if (orb.x > w + pad) orb.x = -pad;
        if (orb.y < -pad) orb.y = h + pad;
        else if (orb.y > h + pad) orb.y = -pad;
      }
      return;
    }

    if (this.config.effect === 'rain') {
      const slope = -0.19; // ~11 deg diagonal left slant
      for (const r of this.rain) {
        r.x += r.speed * slope * dt;
        r.y += r.speed * dt;
        if (r.y - r.len > h + 8 || r.x < -30) {
          r.y = -r.len - this.rng() * (h * 0.18);
          r.x = this.rng() * (w + h * 0.24);
        }
      }
      this.nextRippleIn -= dt;
      if (this.nextRippleIn <= 0 && this.ripples.length < (isPreview ? 6 : 10)) {
        this.ripples.push({
          x: w * (0.06 + this.rng() * 0.88),
          y: h * (0.74 + this.rng() * 0.23),
          age: 0,
          duration: 1.0 + this.rng() * 0.65,
          maxRx: isPreview ? 12 + this.rng() * 9 : 18 + this.rng() * 16,
          alpha: 0.24 + this.rng() * 0.1,
        });
        this.nextRippleIn = isPreview ? 0.22 + this.rng() * 0.28 : 0.26 + this.rng() * 0.42;
      }
      for (let i = this.ripples.length - 1; i >= 0; i--) {
        const rp = this.ripples[i];
        rp.age += dt;
        if (rp.age >= rp.duration) this.ripples.splice(i, 1);
      }
    }
  }

  public render(ctx: CanvasRenderingContext2D): void {
    const w = this.width;
    const h = this.height;
    ctx.clearRect(0, 0, w, h);
    if (this.config.effect === 'none' || w <= 0 || h <= 0) return;

    const pal = PALETTES[this.config.theme];
    const palStr = PALETTE_STRINGS[this.config.theme];
    const mult = intensityMultiplier(this.config.intensity) * (this.config.variant === 'preview' ? 1.15 : 1.0);

    switch (this.config.effect) {
      case 'meteors':
        this.renderMeteors(ctx, pal, palStr, mult);
        break;
      case 'snow':
        this.renderSnow(ctx, palStr, mult);
        break;
      case 'aurora':
        this.renderAurora(ctx, pal, palStr, mult);
        break;
      case 'fireflies':
        this.renderFireflies(ctx, palStr, mult);
        break;
      case 'rain':
        this.renderRain(ctx, palStr, mult);
        break;
    }
    ctx.globalAlpha = 1;
  }

  private renderMeteors(ctx: CanvasRenderingContext2D, pal: ThemePalette, palStr: PaletteStrings, mult: number): void {
    const w = this.width;
    const h = this.height;
    const variant = this.config.variant;
    const bank = this.ensureSprites();

    // Subtle atmospheric night-sky zenith wash stamped from a tiny pre-baked radial sprite (zero per-frame gradient allocations).
    const washAlpha = Math.min(0.11, 0.055 * mult);
    const washR = Math.max(w, h) * 0.78;
    const washCx = w * 0.62;
    const washCy = -h * 0.18;
    if (bank?.zenithWash) {
      ctx.globalAlpha = washAlpha;
      ctx.drawImage(bank.zenithWash, washCx - washR, washCy - washR, washR * 2, washR * 2);
    } else {
      const wash = ctx.createRadialGradient(washCx, washCy, 0, washCx, washCy, washR);
      wash.addColorStop(0, rgba(pal.zenithGlow, washAlpha));
      wash.addColorStop(0.55, rgba(pal.zenithGlow, Math.min(0.045, 0.02 * mult)));
      wash.addColorStop(1, rgba(pal.zenithGlow, 0));
      ctx.fillStyle = wash;
      ctx.fillRect(0, 0, w, h);
    }

    // Subtle twinkling star field using pre-baked sprites (or precomputed rgb() strings in headless mock fallback).
    const t = this.elapsed;
    const useStarSprites = !!(bank && bank.starDot.length > 0 && bank.starCross.length > 0);
    for (const s of this.stars) {
      const tw = 0.66 + 0.34 * Math.sin(t * s.twinkleSpeed + s.phase);
      const a = Math.min(0.62, s.baseAlpha * tw * mult * s.atten);
      if (a <= 0.008) continue;
      if (useStarSprites) {
        ctx.globalAlpha = a;
        if (s.cross) {
          const sprite = bank!.starCross[s.colorIdx % bank!.starCross.length];
          const size = s.r * 6.8;
          ctx.drawImage(sprite, s.x - size * 0.5, s.y - size * 0.5, size, size);
        } else {
          const sprite = bank!.starDot[s.colorIdx % bank!.starDot.length];
          const size = s.r * 2.8;
          ctx.drawImage(sprite, s.x - size * 0.5, s.y - size * 0.5, size, size);
        }
      } else {
        const colStr = palStr.stars[s.colorIdx % palStr.stars.length];
        ctx.globalAlpha = a;
        ctx.fillStyle = colStr;
        ctx.beginPath();
        ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
        ctx.fill();

        if (s.cross) {
          const arm = s.r * 3.1;
          ctx.globalAlpha = a * 0.35;
          ctx.strokeStyle = colStr;
          ctx.lineWidth = 0.7;
          ctx.beginPath();
          ctx.moveTo(s.x - arm, s.y);
          ctx.lineTo(s.x + arm, s.y);
          ctx.moveTo(s.x, s.y - arm);
          ctx.lineTo(s.x, s.y + arm);
          ctx.stroke();
        }
      }
    }

    // Graceful shooting stars with needle-sharp core and fading silver-blue tail (at most 2 active).
    if (this.meteors.length === 0) return;
    ctx.globalAlpha = 1;
    ctx.lineCap = 'round';
    for (const m of this.meteors) {
      const p = clamp(m.age / m.duration, 0, 1);
      const env = Math.pow(Math.sin(p * Math.PI), 0.68);
      const atten = focalAttenuation(m.x, m.y, w, h, variant);
      const alpha = Math.min(0.88, m.peakAlpha * env * mult * (0.85 + 0.15 * atten));
      if (alpha <= 0.01) continue;

      const speed = Math.hypot(m.vx, m.vy) || 1;
      const dx = m.vx / speed;
      const dy = m.vy / speed;
      const tailLen = m.length * (0.55 + 0.45 * env);
      const tx = m.x - dx * tailLen;
      const ty = m.y - dy * tailLen;

      const grad = ctx.createLinearGradient(m.x, m.y, tx, ty);
      grad.addColorStop(0, rgba(pal.meteorHead, alpha));
      grad.addColorStop(0.16, rgba(pal.meteorTail, alpha * 0.62));
      grad.addColorStop(0.58, rgba(pal.meteorTail, alpha * 0.16));
      grad.addColorStop(1, rgba(pal.meteorTail, 0));

      ctx.globalAlpha = 1;
      ctx.strokeStyle = grad;
      ctx.lineWidth = m.width;
      ctx.beginPath();
      ctx.moveTo(m.x, m.y);
      ctx.lineTo(tx, ty);
      ctx.stroke();

      // Tiny luminous head halo
      const haloR = m.width * 4.2;
      if (bank?.meteorHeadHalo) {
        ctx.globalAlpha = alpha;
        ctx.drawImage(bank.meteorHeadHalo, m.x - haloR, m.y - haloR, haloR * 2, haloR * 2);
      } else {
        const headHalo = ctx.createRadialGradient(m.x, m.y, 0, m.x, m.y, haloR);
        headHalo.addColorStop(0, rgba(pal.meteorHead, alpha * 0.88));
        headHalo.addColorStop(0.42, rgba(pal.meteorTail, alpha * 0.28));
        headHalo.addColorStop(1, rgba(pal.meteorTail, 0));
        ctx.fillStyle = headHalo;
        ctx.beginPath();
        ctx.arc(m.x, m.y, haloR, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  private renderSnow(ctx: CanvasRenderingContext2D, palStr: PaletteStrings, mult: number): void {
    const w = this.width;
    const h = this.height;
    const variant = this.config.variant;
    const bank = this.ensureSprites();
    const useSprites = !!(bank && bank.snowSoft.length > 0 && bank.snowCrisp.length > 0);

    for (const f of this.snow) {
      const atten = focalAttenuation(f.x, f.y, w, h, variant);
      const a = Math.min(0.65, f.alpha * mult * atten);
      if (a <= 0.008) continue;

      ctx.globalAlpha = a;
      if (useSprites) {
        if (f.layer === 2) {
          const stamp = bank!.snowSoft[f.colorIdx % bank!.snowSoft.length];
          const size = f.r * 3.1;
          ctx.drawImage(stamp, f.x - size * 0.5, f.y - size * 0.5, size, size);
        } else {
          const stamp = bank!.snowCrisp[f.colorIdx % bank!.snowCrisp.length];
          const size = f.r * 2.5;
          ctx.drawImage(stamp, f.x - size * 0.5, f.y - size * 0.5, size, size);
        }
      } else {
        ctx.fillStyle = palStr.snow[f.colorIdx % palStr.snow.length];
        ctx.beginPath();
        ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  private renderAurora(ctx: CanvasRenderingContext2D, pal: ThemePalette, palStr: PaletteStrings, mult: number): void {
    const w = this.width;
    const h = this.height;
    const t = this.elapsed;
    const scale = pal.auroraScale;
    const bank = this.ensureSprites();
    const useStarSprites = !!(bank && bank.starDot.length > 0);

    // Sparse faint high-altitude star dust behind the curtains.
    for (const s of this.auroraStars) {
      const tw = 0.7 + 0.3 * Math.sin(t * s.twinkleSpeed + s.phase);
      const a = Math.min(0.36, s.baseAlpha * tw * mult);
      if (a <= 0.006) continue;
      ctx.globalAlpha = a;
      if (useStarSprites) {
        const sprite = bank!.starDot[s.colorIdx % bank!.starDot.length];
        const size = s.r * 2.8;
        ctx.drawImage(sprite, s.x - size * 0.5, s.y - size * 0.5, size, size);
      } else {
        ctx.fillStyle = palStr.stars[s.colorIdx % palStr.stars.length];
        ctx.beginPath();
        ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // Layered silk aurora curtains built from overlapping Gaussian radial puffs along drifting waves.
    const nodesPerRibbon = this.config.variant === 'preview' ? 7 : 8;
    for (const r of this.ribbons) {
      const col = pal.auroraBands[r.colorIdx % pal.auroraBands.length];
      const puff = bank?.auroraPuff[r.colorIdx % (bank.auroraPuff.length || 1)] ?? null;
      const breathe = 0.84 + 0.16 * Math.sin(t * 0.24 + r.phase1);
      const baseAlpha = Math.min(0.14, r.alpha * scale * mult * breathe);
      if (baseAlpha <= 0.003) continue;

      const baseY = h * r.yRatio;
      const bandH = h * r.heightRatio;
      const amp = h * r.ampRatio;
      const driftX = Math.sin(t * 0.09 + r.phase2) * 0.09;
      const leftX = (r.xCenter + driftX - r.xSpan * 0.52) * w;
      const rightX = (r.xCenter + driftX + r.xSpan * 0.52) * w;
      const spanW = rightX - leftX;

      for (let i = 0; i < nodesPerRibbon; i++) {
        const u = nodesPerRibbon > 1 ? i / (nodesPerRibbon - 1) : 0.5;
        const env = Math.sin(u * Math.PI);
        const nodeAlpha = baseAlpha * (0.38 + 0.62 * env);
        if (nodeAlpha <= 0.003) continue;

        const cx = leftX + spanW * u;
        const wave =
          Math.sin(u * Math.PI * r.freq1 + t * r.speed1 + r.phase1) * amp +
          Math.sin(u * Math.PI * r.freq2 + t * r.speed2 + r.phase2) * (amp * 0.45);
        const cy = baseY + wave;

        // Wide horizontal silk spread + soft vertical curtain drop (no hard edges anywhere).
        const rx = (spanW / nodesPerRibbon) * (1.85 + 0.35 * env);
        const ry = bandH * (0.58 + 0.42 * env);

        if (puff) {
          ctx.globalAlpha = nodeAlpha;
          ctx.drawImage(puff, cx - rx, cy - ry * 0.72, rx * 2, ry * 1.9);
        } else {
          // Headless fallback for environments without offscreen canvas (e.g. unit test mocks).
          ctx.globalAlpha = 1;
          const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, Math.max(rx, ry));
          grad.addColorStop(0, rgba(col, nodeAlpha));
          grad.addColorStop(1, rgba(col, 0));
          ctx.fillStyle = grad;
          ctx.fillRect(cx - rx, cy - ry, rx * 2, ry * 2);
        }
      }
    }
  }

  private renderFireflies(ctx: CanvasRenderingContext2D, palStr: PaletteStrings, mult: number): void {
    const w = this.width;
    const h = this.height;
    const variant = this.config.variant;
    const bank = this.ensureSprites();
    const useSprites = !!(bank && bank.fireflyGlow.length > 0);
    const t = this.elapsed;

    for (const orb of this.fireflies) {
      const wave = 0.5 + 0.5 * Math.sin(t * orb.pulseSpeed + orb.phase);
      // Smooth lantern breathing curve: lingers subtly dim, blooms gently warm.
      const pulse = 0.14 + 0.86 * wave * wave;
      const atten = focalAttenuation(orb.x, orb.y, w, h, variant);
      const a = Math.min(0.72, 0.52 * pulse * mult * atten);
      if (a <= 0.01) continue;

      ctx.globalAlpha = a;
      if (useSprites) {
        const stamp = bank!.fireflyGlow[orb.colorIdx % bank!.fireflyGlow.length];
        const size = orb.glowR * (1.75 + 0.35 * wave);
        ctx.drawImage(stamp, orb.x - size * 0.5, orb.y - size * 0.5, size, size);
      } else {
        ctx.fillStyle = palStr.fireflies[orb.colorIdx % palStr.fireflies.length];
        ctx.beginPath();
        ctx.arc(orb.x, orb.y, orb.r, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  private renderRain(ctx: CanvasRenderingContext2D, palStr: PaletteStrings, mult: number): void {
    const w = this.width;
    const h = this.height;
    const variant = this.config.variant;
    const slope = -0.19;
    const bank = this.ensureSprites();
    const useRainSprites = !!(bank?.rainFar && bank?.rainNear);

    if (useRainSprites) {
      const spriteFar = bank!.rainFar!;
      const spriteNear = bank!.rainNear!;
      const aspect = spriteFar.width / spriteFar.height;
      for (const r of this.rain) {
        const atten = focalAttenuation(r.x, r.y, w, h, variant);
        const a = Math.min(0.42, r.alpha * mult * atten);
        if (a <= 0.008) continue;
        const dh = r.len * 1.08;
        const dw = dh * aspect;
        ctx.globalAlpha = a;
        // Align sprite's top-right anchor (x1 = w - 4 ≈ 0.833 * w) with (r.x, r.y)
        ctx.drawImage(r.layer === 1 ? spriteNear : spriteFar, r.x - dw * 0.83, r.y - dh * 0.03, dw, dh);
      }
    } else {
      ctx.lineCap = 'round';
      for (const r of this.rain) {
        const atten = focalAttenuation(r.x, r.y, w, h, variant);
        const a = Math.min(0.42, r.alpha * mult * atten);
        if (a <= 0.008) continue;
        const x2 = r.x + r.len * slope;
        const y2 = r.y + r.len;
        ctx.globalAlpha = a;
        ctx.strokeStyle = r.layer === 1 ? palStr.rainHighlight : palStr.rainStreak;
        ctx.lineWidth = r.width;
        ctx.beginPath();
        ctx.moveTo(r.x, r.y);
        ctx.lineTo(x2, y2);
        ctx.stroke();
      }
    }

    // Soft elliptical water ripples near the bottom margin.
    if (this.ripples.length > 0) {
      ctx.strokeStyle = palStr.rainRipple;
      ctx.lineWidth = 0.95;
      for (const rp of this.ripples) {
        const p = clamp(rp.age / rp.duration, 0, 1);
        const ease = 1 - (1 - p) * (1 - p);
        const rx = 3 + rp.maxRx * ease;
        const ry = rx * 0.28;
        const a = Math.min(0.42, rp.alpha * (1 - p) * mult);
        if (a <= 0.006) continue;
        ctx.globalAlpha = a;
        ctx.beginPath();
        ctx.ellipse(rp.x, rp.y, rx, ry, 0, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
  }
}
