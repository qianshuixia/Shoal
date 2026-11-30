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

type IntensityTier = 0 | 1 | 2;
type Rgb = readonly [number, number, number];

function intensityTier(intensity: BackdropIntensity): IntensityTier {
  if (intensity === 'subtle') return 0;
  if (intensity === 'balanced') return 1;
  return 2;
}

interface ThemePalette {
  zenithGlow: Rgb;
  nebulaPrimary: Rgb;
  nebulaSecondary: Rgb;
  stars: readonly Rgb[];
  meteorHead: Rgb;
  meteorTail: Rgb;
  snow: readonly Rgb[];
  snowMist: Rgb;
  auroraBands: readonly Rgb[];
  auroraScale: number;
  fireflies: readonly Rgb[];
  fireflyMistWarm: Rgb;
  fireflyMistForest: Rgb;
  rainStreak: Rgb;
  rainHighlight: Rgb;
  rainRipple: Rgb;
  rainMist: Rgb;
}

const PALETTES: Record<UiTheme, ThemePalette> = {
  midnight: {
    zenithGlow: [92, 134, 245],
    nebulaPrimary: [96, 132, 248],
    nebulaSecondary: [152, 118, 248],
    stars: [
      [224, 238, 255],
      [186, 216, 255],
      [232, 238, 248],
      [204, 188, 255],
    ],
    meteorHead: [248, 252, 255],
    meteorTail: [148, 200, 255],
    snow: [
      [232, 244, 255],
      [198, 226, 255],
      [246, 251, 255],
    ],
    snowMist: [164, 212, 255],
    auroraBands: [
      [56, 198, 248],  // glacier cyan
      [52, 222, 162],  // boreal emerald
      [138, 136, 252], // deep indigo-violet
      [104, 174, 255], // midnight sky blue
    ],
    auroraScale: 1.0,
    fireflies: [
      [253, 230, 138], // soft amber
      [252, 208, 72],  // warm gold
      [167, 243, 208], // pale mint
      [254, 244, 204], // moon cream
    ],
    fireflyMistWarm: [245, 190, 82],
    fireflyMistForest: [74, 176, 136],
    rainStreak: [162, 208, 252],
    rainHighlight: [224, 242, 255],
    rainRipple: [150, 200, 250],
    rainMist: [110, 168, 226],
  },
  obsidian: {
    zenithGlow: [148, 163, 184],
    nebulaPrimary: [122, 142, 188],
    nebulaSecondary: [158, 146, 208],
    stars: [
      [244, 247, 252],
      [206, 216, 228],
      [228, 234, 242],
      [194, 204, 226],
    ],
    meteorHead: [250, 252, 255],
    meteorTail: [192, 210, 232],
    snow: [
      [240, 245, 250],
      [212, 224, 238],
      [248, 251, 255],
    ],
    snowMist: [182, 208, 232],
    auroraBands: [
      [94, 234, 212],  // muted mist teal
      [147, 197, 253], // silver blue
      [172, 180, 252], // faint slate violet
      [148, 174, 204], // moonlit haze
    ],
    auroraScale: 0.9,
    fireflies: [
      [254, 240, 138], // champagne gold
      [251, 191, 36],  // muted amber
      [187, 247, 208], // soft sage
      [248, 246, 240], // warm pearl
    ],
    fireflyMistWarm: [232, 184, 88],
    fireflyMistForest: [92, 168, 138],
    rainStreak: [188, 206, 226],
    rainHighlight: [236, 242, 250],
    rainRipple: [176, 196, 218],
    rainMist: [132, 160, 192],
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

// Computes remaining delay (ms) before the next canvas frame is allowed under targetFps (<= 0 means draw now).
// Prevents 120Hz/144Hz displays from overshooting the configured FPS cap when timers wake slightly early.
export function remainingFrameDelayMs(nowMs: number, lastRenderMs: number, targetFps: number): number {
  if (targetFps <= 0) return Infinity;
  if (lastRenderMs <= 0) return 0;
  const minIntervalMs = 1000 / targetFps;
  const elapsed = nowMs - lastRenderMs;
  // Use only a tiny floating-point epsilon (0.05ms) so exact integer divisors (e.g. 60Hz/30fps) align cleanly without allowing 144Hz/28fps to overshoot.
  return elapsed >= minIntervalMs - 0.05 ? 0 : minIntervalMs - elapsed;
}

// Gentle focal softening in fullscreen mode: keeps the center reading region slightly calmer
// while letting margins, headers, and idle corners breathe — never a hard cutout.
export function focalAttenuation(x: number, y: number, w: number, h: number, variant: BackdropVariant): number {
  if (variant === 'preview' || w <= 0 || h <= 0) return 1;
  const nx = (x / w - 0.56) / 0.42;
  const ny = (y / h - 0.52) / 0.44;
  const d2 = nx * nx + ny * ny;
  if (d2 >= 1) return 1;
  // Smooth cosine falloff: center reads at 0.78, edges stay at 1.00.
  const t = 1 - d2;
  return 1 - 0.22 * t * t;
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
  sparklePhase: number;
}

interface SnowFlake {
  x: number;
  y: number;
  // 0: distant fine snow, 1: mid snow dot, 2: rotating hex ice crystal, 3: near foreground bokeh flake
  layer: 0 | 1 | 2 | 3;
  r: number;
  vy: number;
  driftAmp: number;
  driftFreq: number;
  phase: number;
  rot: number;
  rotSpeed: number;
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
  hasRays: boolean;
}

interface FireflyOrb {
  x: number;
  y: number;
  prevX: number;
  prevY: number;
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
  near: boolean;
}

interface RainStreak {
  x: number;
  y: number;
  layer: 0 | 1 | 2; // 0 distant, 1 mid, 2 near hero streak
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
  doubleRing: boolean;
}

interface GlassDroplet {
  x: number;
  y: number;
  r: number;
  alpha: number;
  slideSpeed: number;
  slideTimer: number;
  sliding: boolean;
  wobblePhase: number;
}

interface SpriteBank {
  theme: UiTheme;
  zenithWash: HTMLCanvasElement | null;
  nebulaPrimary: HTMLCanvasElement | null;
  nebulaSecondary: HTMLCanvasElement | null;
  starDot: HTMLCanvasElement[];
  starCross: HTMLCanvasElement[];
  meteorTail: HTMLCanvasElement | null;
  meteorHeadHalo: HTMLCanvasElement | null;
  snowCrisp: HTMLCanvasElement[];
  snowSoft: HTMLCanvasElement[];
  snowCrystal: HTMLCanvasElement[];
  snowBokeh: HTMLCanvasElement[];
  snowMist: HTMLCanvasElement | null;
  fireflyGlow: HTMLCanvasElement[];
  fireflyMistWarm: HTMLCanvasElement | null;
  fireflyMistForest: HTMLCanvasElement | null;
  auroraPuff: HTMLCanvasElement[];
  auroraRay: HTMLCanvasElement[];
  rainFar: HTMLCanvasElement | null;
  rainNear: HTMLCanvasElement | null;
  rainHero: HTMLCanvasElement | null;
  rainDroplet: HTMLCanvasElement | null;
  rainMist: HTMLCanvasElement | null;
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
  const size = 28;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  const half = size / 2;
  // Soft inner glow
  const glow = ctx.createRadialGradient(half, half, 0, half, half, half * 0.72);
  glow.addColorStop(0, rgba(col, 0.95));
  glow.addColorStop(0.32, rgba(col, 0.34));
  glow.addColorStop(1, rgba(col, 0));
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, size, size);
  // Crisp star core
  ctx.fillStyle = rgb(col);
  ctx.beginPath();
  ctx.arc(half, half, 2.7, 0, Math.PI * 2);
  ctx.fill();
  // Soft 4-point diffraction cross
  ctx.strokeStyle = rgba(col, 0.48);
  ctx.lineWidth = 1.5;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(2, half);
  ctx.lineTo(size - 2, half);
  ctx.moveTo(half, 2);
  ctx.lineTo(half, size - 2);
  ctx.stroke();
  return c;
}

// Pre-baked horizontal meteor needle-tail sprite (tail at x=0 -> head at x=w) so hot meteor loops never allocate CanvasGradient or rgba() strings.
function makeMeteorTailSprite(headCol: Rgb, tailCol: Rgb): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  const w = 160;
  const h = 12;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  const midY = h / 2;
  const grad = ctx.createLinearGradient(w - 2, midY, 2, midY);
  grad.addColorStop(0, rgba(headCol, 1));
  grad.addColorStop(0.18, rgba(tailCol, 0.7));
  grad.addColorStop(0.58, rgba(tailCol, 0.22));
  grad.addColorStop(1, rgba(tailCol, 0));
  ctx.strokeStyle = grad;
  ctx.lineWidth = 3.2;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(w - 2, midY);
  ctx.lineTo(2, midY);
  ctx.stroke();
  return c;
}

// Pre-baked 6-pointed dendrite snow crystal sprite with soft frost halo (zero per-frame geometry cost).
function makeSnowCrystalSprite(col: Rgb): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  const size = 36;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  const half = size / 2;
  const arm = half - 4;

  // Frosty radial halo behind the crystal so it reads as soft falling snow rather than a sharp sticker.
  const halo = ctx.createRadialGradient(half, half, 0, half, half, half);
  halo.addColorStop(0, rgba(col, 0.64));
  halo.addColorStop(0.42, rgba(col, 0.28));
  halo.addColorStop(0.76, rgba(col, 0.08));
  halo.addColorStop(1, rgba(col, 0));
  ctx.fillStyle = halo;
  ctx.fillRect(0, 0, size, size);

  ctx.save();
  ctx.translate(half, half);
  ctx.strokeStyle = rgba(col, 0.84);
  ctx.lineCap = 'round';
  ctx.lineWidth = 1.3;
  for (let i = 0; i < 6; i++) {
    ctx.save();
    ctx.rotate((i * Math.PI) / 3);
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(0, -arm);
    // Outer twin crystalline branches
    ctx.moveTo(0, -arm * 0.56);
    ctx.lineTo(-arm * 0.28, -arm * 0.78);
    ctx.moveTo(0, -arm * 0.56);
    ctx.lineTo(arm * 0.28, -arm * 0.78);
    // Inner tiny crystalline barb
    ctx.moveTo(0, -arm * 0.30);
    ctx.lineTo(-arm * 0.16, -arm * 0.44);
    ctx.moveTo(0, -arm * 0.30);
    ctx.lineTo(arm * 0.16, -arm * 0.44);
    ctx.stroke();
    ctx.restore();
  }
  ctx.fillStyle = rgba([255, 255, 255], 0.96);
  ctx.beginPath();
  ctx.arc(0, 0, 2.2, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
  return c;
}

// Pre-baked vertical boreal curtain light beam stamped softly along aurora ribbons.
function makeAuroraRaySprite(col: Rgb): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  const w = 48;
  const h = 144;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');
  if (!ctx) return null;

  // Vertical curtain luminescence: bright crisp lower-mid skirt fading gently up and down.
  const vGrad = ctx.createLinearGradient(0, 0, 0, h);
  vGrad.addColorStop(0, rgba(col, 0));
  vGrad.addColorStop(0.24, rgba(col, 0.22));
  vGrad.addColorStop(0.62, rgba(col, 0.78));
  vGrad.addColorStop(0.84, rgba(col, 0.38));
  vGrad.addColorStop(1, rgba(col, 0));
  ctx.fillStyle = vGrad;
  ctx.fillRect(0, 0, w, h);

  // Horizontal Gaussian mask so rays have zero vertical seam edges.
  ctx.globalCompositeOperation = 'destination-in';
  const hGrad = ctx.createLinearGradient(0, 0, w, 0);
  hGrad.addColorStop(0, 'rgba(0,0,0,0)');
  hGrad.addColorStop(0.32, 'rgba(0,0,0,0.68)');
  hGrad.addColorStop(0.5, 'rgba(0,0,0,1)');
  hGrad.addColorStop(0.68, 'rgba(0,0,0,0.68)');
  hGrad.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = hGrad;
  ctx.fillRect(0, 0, w, h);
  return c;
}

function makeRainStreakSprite(streakCol: Rgb, tipCol: Rgb, widthPx: number, w = 24, h = 64): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  // Pre-bake the -0.19 diagonal slant so renderRain draws each streak with a single drawImage().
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
  grad.addColorStop(0.42, rgba(streakCol, 0.24));
  grad.addColorStop(0.78, rgba(streakCol, 0.72));
  grad.addColorStop(0.94, rgba(tipCol, 0.94));
  grad.addColorStop(1, rgba(tipCol, 0.88));
  ctx.strokeStyle = grad;
  ctx.lineWidth = widthPx;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
  return c;
}

// Pre-baked translucent glass condensation raindrop with rim refraction and crisp specular pinpoint.
function makeRainDropletSprite(col: Rgb, hi: Rgb): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  const w = 24;
  const h = 30;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  const cx = w / 2;
  const cy = h * 0.56;
  const rx = 6.2;
  const ry = 8.4;

  // Soft outer wet halo
  const body = ctx.createRadialGradient(cx, cy + 1.5, 1, cx, cy, ry * 1.15);
  body.addColorStop(0, rgba(col, 0.14));
  body.addColorStop(0.68, rgba(col, 0.28));
  body.addColorStop(0.92, rgba(hi, 0.62));
  body.addColorStop(1, rgba(hi, 0));
  ctx.fillStyle = body;
  ctx.beginPath();
  ctx.ellipse(cx, cy, rx * 1.12, ry * 1.08, 0, 0, Math.PI * 2);
  ctx.fill();

  // Lower meniscus bright arc
  ctx.strokeStyle = rgba(hi, 0.88);
  ctx.lineWidth = 1.25;
  ctx.beginPath();
  ctx.ellipse(cx, cy + 0.5, rx * 0.78, ry * 0.76, 0, Math.PI * 0.18, Math.PI * 0.82);
  ctx.stroke();

  // Crisp upper-left specular pinpoint
  ctx.fillStyle = 'rgba(255,255,255,0.92)';
  ctx.beginPath();
  ctx.arc(cx - 2.1, cy - 2.8, 1.35, 0, Math.PI * 2);
  ctx.fill();
  return c;
}

function buildSpriteBank(theme: UiTheme): SpriteBank | null {
  if (typeof document === 'undefined') return null;
  const pal = PALETTES[theme];

  const zenithWash = makeRadialSprite(96, [
    [0, rgba(pal.zenithGlow, 1)],
    [0.52, rgba(pal.zenithGlow, 0.38)],
    [1, rgba(pal.zenithGlow, 0)],
  ]);
  const nebulaPrimary = makeRadialSprite(128, [
    [0, rgba(pal.nebulaPrimary, 0.85)],
    [0.42, rgba(pal.nebulaPrimary, 0.34)],
    [0.78, rgba(pal.nebulaPrimary, 0.08)],
    [1, rgba(pal.nebulaPrimary, 0)],
  ]);
  const nebulaSecondary = makeRadialSprite(128, [
    [0, rgba(pal.nebulaSecondary, 0.82)],
    [0.45, rgba(pal.nebulaSecondary, 0.30)],
    [0.8, rgba(pal.nebulaSecondary, 0.06)],
    [1, rgba(pal.nebulaSecondary, 0)],
  ]);

  const starDot: HTMLCanvasElement[] = [];
  const starCross: HTMLCanvasElement[] = [];
  for (const col of pal.stars) {
    const dot = makeRadialSprite(14, [
      [0, rgba(col, 1)],
      [0.48, rgba(col, 0.84)],
      [0.82, rgba(col, 0.18)],
      [1, rgba(col, 0)],
    ]);
    if (dot) starDot.push(dot);
    const cross = makeStarCrossSprite(col);
    if (cross) starCross.push(cross);
  }

  const meteorTail = makeMeteorTailSprite(pal.meteorHead, pal.meteorTail);
  const meteorHeadHalo = makeRadialSprite(36, [
    [0, rgba(pal.meteorHead, 0.96)],
    [0.36, rgba(pal.meteorTail, 0.38)],
    [0.72, rgba(pal.meteorTail, 0.09)],
    [1, rgba(pal.meteorTail, 0)],
  ]);

  const snowCrisp: HTMLCanvasElement[] = [];
  const snowSoft: HTMLCanvasElement[] = [];
  const snowCrystal: HTMLCanvasElement[] = [];
  const snowBokeh: HTMLCanvasElement[] = [];
  for (const col of pal.snow) {
    const crisp = makeRadialSprite(14, [
      [0, rgba(col, 1)],
      [0.58, rgba(col, 0.86)],
      [1, rgba(col, 0)],
    ]);
    if (crisp) snowCrisp.push(crisp);
    const s = makeRadialSprite(32, [
      [0, rgba(col, 0.98)],
      [0.34, rgba(col, 0.62)],
      [0.7, rgba(col, 0.18)],
      [1, rgba(col, 0)],
    ]);
    if (s) snowSoft.push(s);
    const cry = makeSnowCrystalSprite(col);
    if (cry) snowCrystal.push(cry);
    const bokeh = makeRadialSprite(48, [
      [0, rgba(col, 0.88)],
      [0.32, rgba(col, 0.56)],
      [0.64, rgba(col, 0.22)],
      [0.86, rgba(col, 0.05)],
      [1, rgba(col, 0)],
    ]);
    if (bokeh) snowBokeh.push(bokeh);
  }
  const snowMist = makeRadialSprite(128, [
    [0, rgba(pal.snowMist, 0.88)],
    [0.45, rgba(pal.snowMist, 0.36)],
    [0.8, rgba(pal.snowMist, 0.08)],
    [1, rgba(pal.snowMist, 0)],
  ]);

  const fireflyGlow: HTMLCanvasElement[] = [];
  for (const col of pal.fireflies) {
    const s = makeRadialSprite(64, [
      [0, 'rgba(255,253,242,1)'],
      [0.14, rgba(col, 0.94)],
      [0.36, rgba(col, 0.42)],
      [0.68, rgba(col, 0.11)],
      [1, rgba(col, 0)],
    ]);
    if (s) fireflyGlow.push(s);
  }
  const fireflyMistWarm = makeRadialSprite(128, [
    [0, rgba(pal.fireflyMistWarm, 0.82)],
    [0.48, rgba(pal.fireflyMistWarm, 0.28)],
    [1, rgba(pal.fireflyMistWarm, 0)],
  ]);
  const fireflyMistForest = makeRadialSprite(128, [
    [0, rgba(pal.fireflyMistForest, 0.78)],
    [0.5, rgba(pal.fireflyMistForest, 0.24)],
    [1, rgba(pal.fireflyMistForest, 0)],
  ]);

  // Smooth Gaussian-like radial puff + vertical curtain rays for hard-edge-free aurora.
  const auroraPuff: HTMLCanvasElement[] = [];
  const auroraRay: HTMLCanvasElement[] = [];
  for (const col of pal.auroraBands) {
    const s = makeRadialSprite(128, [
      [0, rgba(col, 0.92)],
      [0.24, rgba(col, 0.60)],
      [0.54, rgba(col, 0.26)],
      [0.80, rgba(col, 0.07)],
      [1, rgba(col, 0)],
    ]);
    if (s) auroraPuff.push(s);
    const ray = makeAuroraRaySprite(col);
    if (ray) auroraRay.push(ray);
  }

  const rainFar = makeRainStreakSprite(pal.rainStreak, pal.rainStreak, 1.5, 24, 64);
  const rainNear = makeRainStreakSprite(pal.rainStreak, pal.rainHighlight, 2.2, 28, 84);
  const rainHero = makeRainStreakSprite(pal.rainHighlight, [242, 249, 255], 2.7, 34, 112);
  const rainDroplet = makeRainDropletSprite(pal.rainStreak, pal.rainHighlight);
  const rainMist = makeRadialSprite(128, [
    [0, rgba(pal.rainMist, 0.84)],
    [0.46, rgba(pal.rainMist, 0.34)],
    [0.82, rgba(pal.rainMist, 0.07)],
    [1, rgba(pal.rainMist, 0)],
  ]);

  if (!snowSoft.length || !fireflyGlow.length || !auroraPuff.length) return null;
  return {
    theme,
    zenithWash,
    nebulaPrimary,
    nebulaSecondary,
    starDot,
    starCross,
    meteorTail,
    meteorHeadHalo,
    snowCrisp,
    snowSoft,
    snowCrystal,
    snowBokeh,
    snowMist,
    fireflyGlow,
    fireflyMistWarm,
    fireflyMistForest,
    auroraPuff,
    auroraRay,
    rainFar,
    rainNear,
    rainHero,
    rainDroplet,
    rainMist,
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
  private droplets: GlassDroplet[] = [];
  private nextRippleIn = 0.4;

  constructor(initial: BackdropRenderConfig) {
    this.config = { ...initial };
  }

  public getConfig(): BackdropRenderConfig {
    return this.config;
  }

  public setConfig(next: BackdropRenderConfig): void {
    const effectChanged = next.effect !== this.config.effect;
    const intensityChanged = next.intensity !== this.config.intensity;
    const variantChanged = next.variant !== this.config.variant;
    const themeChanged = next.theme !== this.config.theme;
    const rmChanged = Boolean(next.reducedMotion) !== Boolean(this.config.reducedMotion);
    this.config = { ...next };
    if (themeChanged) this.sprites = null;
    if ((effectChanged || intensityChanged || variantChanged || rmChanged) && this.width > 0 && this.height > 0) {
      this.rebuildScene();
    }
  }

  // Adaptive internal canvas scale: keeps ambient layers soft and crisp while avoiding 4K/2x pixel overfill.
  public recommendedDpr(deviceDpr: number): number {
    const dpr = Math.max(1, deviceDpr || 1);
    if (this.config.variant === 'preview') return Math.min(dpr, 1.5);
    if (this.config.effect === 'aurora') return 0.45;
    return 1;
  }

  // Adaptive frame cadence per preset & tier: lowest draw cost on subtle, smooth and bounded on vivid.
  public recommendedFps(): number {
    if (this.config.effect === 'none' || this.config.reducedMotion) return 0;
    const isPreview = this.config.variant === 'preview';
    const tier = intensityTier(this.config.intensity);
    switch (this.config.effect) {
      case 'meteors':
        // High fluidity while a shooting star is crossing; calm low-fps during twinkling-only lulls.
        if (this.meteors.length > 0 || this.nextMeteorIn <= 0.12) {
          return tier === 0 ? 32 : tier === 1 ? 36 : 38;
        }
        return isPreview ? 24 : tier === 0 ? 12 : tier === 1 ? 14 : 15;
      case 'aurora':
        return isPreview ? 22 : tier === 0 ? 16 : tier === 1 ? 18 : 20;
      case 'fireflies':
        return isPreview ? 26 : tier === 0 ? 20 : 24;
      case 'snow':
        return isPreview ? 28 : tier === 0 ? 20 : tier === 1 ? 24 : 26;
      case 'rain':
        return isPreview ? 28 : tier === 0 ? 24 : tier === 1 ? 28 : 30;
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
    if (typeof document === 'undefined') return null;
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
    const { effect, variant, intensity } = this.config;
    const tier = intensityTier(intensity);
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
    this.droplets = [];

    if (effect === 'none') return;

    if (effect === 'meteors') {
      const baseStars = variant === 'preview'
        ? clamp(Math.round(area / 2600), 26, 62)
        : clamp(Math.round(area / 15500), 58, 108);
      const densityScale = tier === 0 ? 1.0 : tier === 1 ? 1.32 : 1.66;
      const starCount = Math.min(variant === 'preview' ? 88 : 185, Math.round(baseStars * densityScale));
      const brightRate = tier === 0 ? 0.16 : tier === 1 ? 0.22 : 0.28;
      for (let i = 0; i < starCount; i++) {
        const bright = this.rng() < brightRate;
        const sx = this.rng() * w;
        const sy = this.rng() * h * (variant === 'preview' ? 1 : 0.95);
        this.stars.push({
          x: sx,
          y: sy,
          r: bright ? 1.2 + this.rng() * 0.65 : 0.65 + this.rng() * 0.72,
          baseAlpha: bright ? 0.36 + this.rng() * 0.2 : 0.16 + this.rng() * 0.2,
          atten: focalAttenuation(sx, sy, w, h, variant),
          twinkleSpeed: 0.55 + this.rng() * 1.25,
          phase: this.rng() * Math.PI * 2,
          colorIdx: Math.floor(this.rng() * 4),
          cross: bright && this.rng() < (tier === 2 ? 0.74 : 0.62),
        });
      }
      if (this.config.reducedMotion) {
        this.meteors.push(this.createMeteor(true, 0));
        if (tier >= 1) this.meteors.push(this.createMeteor(true, 1));
      } else {
        this.nextMeteorIn = variant === 'preview' ? 0.14 : tier === 2 ? 0.26 : 0.42;
      }
      return;
    }

    if (effect === 'snow') {
      // Tier 0 preserves former maximum density; Tier 1 & 2 layer crisp crystals and foreground bokeh snow.
      const baseCount = variant === 'preview'
        ? clamp(Math.round(area / 1950), 32, 72)
        : clamp(Math.round(area / 14000), 60, 102);
      const densityScale = tier === 0 ? 1.0 : tier === 1 ? 1.46 : 2.0;
      const count = Math.min(variant === 'preview' ? 112 : 206, Math.round(baseCount * densityScale));
      const scale = variant === 'preview' ? 0.86 : 1;
      for (let i = 0; i < count; i++) {
        const p = this.rng();
        let layer: 0 | 1 | 2 | 3;
        if (tier === 0) {
          layer = p < 0.44 ? 0 : p < 0.84 ? 1 : 3;
        } else if (tier === 1) {
          layer = p < 0.38 ? 0 : p < 0.72 ? 1 : p < 0.87 ? 2 : 3;
        } else {
          layer = p < 0.34 ? 0 : p < 0.64 ? 1 : p < 0.83 ? 2 : 3;
        }
        const r = layer === 0
          ? (0.95 + this.rng() * 0.65) * scale
          : layer === 1
            ? (1.85 + this.rng() * 1.15) * scale
            : layer === 2
              ? (3.1 + this.rng() * 2.3) * scale // crisp rotating dendrite crystal with varied natural scale
              : (4.0 + this.rng() * 2.8) * scale; // near soft bokeh puff
        const vy = layer === 0
          ? 15 + this.rng() * 10
          : layer === 1
            ? 26 + this.rng() * 13
            : layer === 2
              ? 28 + this.rng() * 14
              : 40 + this.rng() * 16;
        const alpha = layer === 0
          ? 0.24 + this.rng() * 0.16
          : layer === 1
            ? 0.36 + this.rng() * 0.18
            : layer === 2
              ? 0.30 + this.rng() * 0.18
              : 0.26 + this.rng() * 0.17;
        this.snow.push({
          x: this.rng() * w,
          y: this.rng() * h,
          layer,
          r,
          vy: variant === 'preview' ? vy * 0.82 : vy,
          driftAmp: layer === 0 ? 6 + this.rng() * 6 : layer === 1 ? 11 + this.rng() * 9 : 16 + this.rng() * 12,
          driftFreq: 0.35 + this.rng() * 0.55,
          phase: this.rng() * Math.PI * 2,
          rot: this.rng() * Math.PI * 2,
          rotSpeed: (this.rng() - 0.5) * 0.75,
          alpha,
          colorIdx: Math.floor(this.rng() * 3),
        });
      }
      return;
    }

    if (effect === 'aurora') {
      this.ribbons = [
        {
          yRatio: 0.15,
          heightRatio: 0.44,
          ampRatio: 0.062,
          freq1: 1.4,
          freq2: 2.6,
          speed1: 0.19,
          speed2: -0.11,
          phase1: 0.4,
          phase2: 1.9,
          alpha: 0.062,
          colorIdx: 0,
          xCenter: 0.32,
          xSpan: 0.76,
          hasRays: tier >= 1,
        },
        {
          yRatio: 0.21,
          heightRatio: 0.46,
          ampRatio: 0.068,
          freq1: 1.2,
          freq2: 2.3,
          speed1: -0.15,
          speed2: 0.10,
          phase1: 2.1,
          phase2: 0.7,
          alpha: 0.056,
          colorIdx: 1,
          xCenter: 0.68,
          xSpan: 0.72,
          hasRays: tier >= 1,
        },
        {
          yRatio: 0.12,
          heightRatio: 0.40,
          ampRatio: 0.052,
          freq1: 1.7,
          freq2: 3.1,
          speed1: 0.13,
          speed2: 0.16,
          phase1: 4.0,
          phase2: 3.1,
          alpha: 0.050,
          colorIdx: 2,
          xCenter: 0.52,
          xSpan: 0.86,
          hasRays: tier === 2,
        },
      ];
      if (tier >= 1) {
        this.ribbons.push({
          yRatio: 0.28,
          heightRatio: 0.36,
          ampRatio: 0.055,
          freq1: 1.5,
          freq2: 2.8,
          speed1: -0.12,
          speed2: -0.14,
          phase1: 1.1,
          phase2: 4.4,
          alpha: 0.044,
          colorIdx: 3,
          xCenter: 0.46,
          xSpan: 0.82,
          hasRays: tier === 2,
        });
      }
      const baseStars = variant === 'preview' ? 22 : clamp(Math.round(area / 32000), 28, 52);
      const starCount = Math.min(variant === 'preview' ? 42 : 88, Math.round(baseStars * (tier === 0 ? 1 : tier === 1 ? 1.35 : 1.7)));
      for (let i = 0; i < starCount; i++) {
        this.auroraStars.push({
          x: this.rng() * w,
          y: this.rng() * h * 0.78,
          r: 0.58 + this.rng() * 0.65,
          baseAlpha: 0.13 + this.rng() * 0.18,
          atten: 1,
          twinkleSpeed: 0.45 + this.rng() * 0.85,
          phase: this.rng() * Math.PI * 2,
          colorIdx: Math.floor(this.rng() * 4),
          cross: tier === 2 && this.rng() < 0.12,
        });
      }
      return;
    }

    if (effect === 'fireflies') {
      const baseCount = variant === 'preview'
        ? clamp(Math.round(area / 4200), 15, 28)
        : clamp(Math.round(area / 31000), 30, 46);
      const densityScale = tier === 0 ? 1.0 : tier === 1 ? 1.45 : 1.98;
      const count = Math.min(variant === 'preview' ? 48 : 92, Math.round(baseCount * densityScale));
      for (let i = 0; i < count; i++) {
        const near = tier >= 1 && this.rng() < (tier === 2 ? 0.22 : 0.12);
        let x = this.rng() * w;
        let y = this.rng() * h;
        if (variant === 'fullscreen' && (near || i % 3 !== 0)) {
          const edge = this.rng();
          if (edge < 0.38) x = this.rng() < 0.5 ? this.rng() * w * 0.3 : w * (0.7 + this.rng() * 0.3);
          else if (edge < 0.76) y = this.rng() < 0.5 ? this.rng() * h * 0.32 : h * (0.68 + this.rng() * 0.32);
        }
        const angle = this.rng() * Math.PI * 2;
        const speed = (variant === 'preview' ? 11 : 13) + this.rng() * (near ? 10 : 15);
        const baseR = (variant === 'preview' ? 1.25 : 1.5) + this.rng() * 1.0;
        const r = near ? baseR * 1.45 : baseR;
        this.fireflies.push({
          x,
          y,
          prevX: x,
          prevY: y,
          vx: Math.cos(angle) * speed,
          vy: Math.sin(angle) * speed,
          angle,
          turnSpeed: (this.rng() - 0.5) * 0.9,
          speed,
          r,
          glowR: r * (near ? 7.4 + this.rng() * 3.0 : 5.8 + this.rng() * 2.8),
          pulseSpeed: 0.72 + this.rng() * 0.95,
          phase: this.rng() * Math.PI * 2,
          colorIdx: Math.floor(this.rng() * 4),
          near,
        });
      }
      return;
    }

    if (effect === 'rain') {
      const baseCount = variant === 'preview'
        ? clamp(Math.round(area / 2100), 30, 62)
        : clamp(Math.round(area / 15500), 58, 94);
      const densityScale = tier === 0 ? 1.0 : tier === 1 ? 1.46 : 1.98;
      const count = Math.min(variant === 'preview' ? 96 : 188, Math.round(baseCount * densityScale));
      const lenScale = variant === 'preview' ? 0.66 : 1;
      const spdScale = variant === 'preview' ? 0.72 : 1;
      for (let i = 0; i < count; i++) {
        const p = this.rng();
        const layer: 0 | 1 | 2 = tier === 2 && p > 0.84 ? 2 : p < 0.52 ? 0 : 1;
        this.rain.push({
          x: this.rng() * (w + h * 0.24),
          y: this.rng() * h,
          layer,
          len: (layer === 0 ? 22 + this.rng() * 14 : layer === 1 ? 36 + this.rng() * 22 : 52 + this.rng() * 26) * lenScale,
          speed: (layer === 0 ? 260 + this.rng() * 80 : layer === 1 ? 390 + this.rng() * 120 : 510 + this.rng() * 140) * spdScale,
          width: layer === 0 ? 0.8 : layer === 1 ? 1.15 : 1.5,
          alpha: layer === 0 ? 0.13 + this.rng() * 0.08 : layer === 1 ? 0.22 + this.rng() * 0.12 : 0.28 + this.rng() * 0.14,
        });
      }

      // Edge glass condensation droplets for medium/high tiers (kept strictly near margins so center text stays clear).
      if (tier >= 1) {
        const dropCount = variant === 'preview' ? (tier === 2 ? 7 : 4) : (tier === 2 ? 14 : 7);
        for (let i = 0; i < dropCount; i++) {
          const leftSide = i % 2 === 0;
          const margin = variant === 'preview' ? 0.18 : 0.11;
          const dx = leftSide
            ? w * (0.012 + this.rng() * margin)
            : w * (1 - 0.012 - this.rng() * margin);
          const dy = h * (0.06 + this.rng() * 0.84);
          this.droplets.push({
            x: dx,
            y: dy,
            r: (variant === 'preview' ? 2.4 : 3.2) + this.rng() * (tier === 2 ? 3.2 : 1.8),
            alpha: 0.28 + this.rng() * 0.28,
            slideSpeed: 18 + this.rng() * 28,
            slideTimer: 1.4 + this.rng() * 4.5,
            sliding: tier === 2 && i % 4 === 0,
            wobblePhase: this.rng() * Math.PI * 2,
          });
        }
      }

      const seedRipples = tier === 2 ? 4 : 2;
      for (let i = 0; i < seedRipples; i++) {
        this.ripples.push({
          x: w * (0.14 + (i / Math.max(1, seedRipples)) * 0.72 + this.rng() * 0.08),
          y: h * (0.78 + this.rng() * 0.17),
          age: 0.15 + this.rng() * 0.55,
          duration: 1.15 + this.rng() * 0.4,
          maxRx: variant === 'preview' ? 13 + this.rng() * 6 : 22 + this.rng() * 14,
          alpha: 0.28 + this.rng() * 0.08,
          doubleRing: tier >= 1,
        });
      }
      this.nextRippleIn = tier === 2 ? 0.14 : 0.22;
    }
  }

  private createMeteor(staticPose = false, poseIndex = 0): MeteorBolt {
    const w = this.width;
    const h = this.height;
    const isPreview = this.config.variant === 'preview';
    const tier = intensityTier(this.config.intensity);
    // Diagonal 24°..35° top-right toward bottom-left for graceful eye sweep.
    const angleDeg = 24 + this.rng() * 11;
    const rad = (angleDeg * Math.PI) / 180;
    const speed = isPreview ? 235 + this.rng() * 120 : 450 + this.rng() * 220;
    const vx = -Math.cos(rad) * speed;
    const vy = Math.sin(rad) * speed;
    const duration = isPreview ? 0.78 + this.rng() * 0.35 : 1.15 + this.rng() * 0.55;
    const lengthBoost = tier === 2 ? 1.24 : tier === 1 ? 1.12 : 1.0;
    const length = (isPreview ? 72 + this.rng() * 48 : 165 + this.rng() * 115) * lengthBoost;
    const startX = staticPose
      ? w * (poseIndex === 0 ? 0.76 : 0.48)
      : w * (0.30 + this.rng() * 0.78);
    const startY = staticPose
      ? h * (poseIndex === 0 ? 0.16 : 0.34)
      : -14 + this.rng() * h * 0.38;
    const age = staticPose ? duration * (poseIndex === 0 ? 0.42 : 0.55) : 0;
    return {
      x: startX + vx * age,
      y: startY + vy * age,
      vx,
      vy,
      length,
      width: (isPreview ? 1.25 : 1.4 + this.rng() * 0.65) * (tier === 2 ? 1.14 : 1),
      age,
      duration,
      peakAlpha: 0.68 + this.rng() * 0.22,
      sparklePhase: this.rng() * Math.PI * 2,
    };
  }

  public step(dtSec: number): void {
    if (this.config.effect === 'none' || this.config.reducedMotion) return;
    // Allow up to 0.16s per step so throttled low-fps cadences keep true real-time velocity.
    const dt = clamp(dtSec, 0, 0.16);
    this.elapsed += dt;
    const w = this.width;
    const h = this.height;
    const isPreview = this.config.variant === 'preview';
    const tier = intensityTier(this.config.intensity);

    if (this.config.effect === 'meteors') {
      this.nextMeteorIn -= dt;
      const maxActive = tier === 0 ? 2 : tier === 1 ? 3 : 4;
      if (this.nextMeteorIn <= 0 && this.meteors.length < maxActive) {
        this.meteors.push(this.createMeteor(false));
        // Vivid tier occasionally triggers a twin meteor pair for a poetic shower feel.
        if (tier === 2 && this.meteors.length < maxActive && this.rng() < 0.28) {
          this.meteors.push(this.createMeteor(false));
        }
        this.nextMeteorIn = isPreview
          ? (tier === 2 ? 0.68 : 0.92) + this.rng() * 0.95
          : (tier === 0 ? 2.0 : tier === 1 ? 1.5 : 1.05) + this.rng() * (tier === 0 ? 2.6 : tier === 1 ? 1.9 : 1.45);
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
      // Gentle winter breeze with soft gusts at medium/high tiers so snowfall feels truly alive.
      const gust = tier === 2 ? Math.sin(this.elapsed * 0.34) * 11 : tier === 1 ? Math.sin(this.elapsed * 0.26) * 8 : 0;
      const globalWind = (tier === 2 ? 12 : 8) + Math.sin(this.elapsed * 0.18) * 6 + gust;
      for (const f of this.snow) {
        const layerWind = f.layer === 0 ? 0.55 : f.layer === 1 ? 0.92 : f.layer === 2 ? 1.08 : 1.32;
        const sway = Math.sin(this.elapsed * f.driftFreq + f.phase) * f.driftAmp * 0.48;
        f.x += (globalWind * layerWind + sway) * dt;
        f.y += f.vy * dt;
        if (f.layer === 2) f.rot += f.rotSpeed * dt;
        const pad = f.r * 2.4 + 6;
        if (f.y > h + pad) {
          f.y = -pad;
          f.x = this.rng() * w;
        }
        if (f.x > w + pad) f.x = -pad;
        else if (f.x < -pad) f.x = w + pad;
      }
      return;
    }

    if (this.config.effect === 'fireflies') {
      const pad = 32;
      for (const orb of this.fireflies) {
        orb.prevX = orb.x;
        orb.prevY = orb.y;
        orb.turnSpeed += (this.rng() - 0.5) * 1.15 * dt;
        orb.turnSpeed = clamp(orb.turnSpeed, -0.78, 0.78);
        orb.angle += orb.turnSpeed * dt;
        orb.vx = Math.cos(orb.angle) * orb.speed;
        orb.vy = Math.sin(orb.angle) * orb.speed;
        orb.x += orb.vx * dt;
        orb.y += orb.vy * dt;
        if (orb.x < -pad) { orb.x = w + pad; orb.prevX = orb.x; }
        else if (orb.x > w + pad) { orb.x = -pad; orb.prevX = orb.x; }
        if (orb.y < -pad) { orb.y = h + pad; orb.prevY = orb.y; }
        else if (orb.y > h + pad) { orb.y = -pad; orb.prevY = orb.y; }
      }
      return;
    }

    if (this.config.effect === 'rain') {
      const slope = -0.19; // ~11 deg diagonal left slant
      for (const r of this.rain) {
        r.x += r.speed * slope * dt;
        r.y += r.speed * dt;
        if (r.y - r.len > h + 8 || r.x < -34) {
          r.y = -r.len - this.rng() * (h * 0.18);
          r.x = this.rng() * (w + h * 0.24);
        }
      }

      // Gently animate edge glass droplets (stationary condensation + occasional slow vertical slide).
      for (const d of this.droplets) {
        d.slideTimer -= dt;
        if (d.sliding) {
          d.y += d.slideSpeed * dt;
          d.x += Math.sin(this.elapsed * 3.2 + d.wobblePhase) * 4 * dt;
          if (d.slideTimer <= 0) {
            d.sliding = false;
            d.slideTimer = 2.0 + this.rng() * 4.5;
          }
          if (d.y > h + 12) {
            d.y = -8;
            d.sliding = false;
            d.slideTimer = 1.6 + this.rng() * 3.8;
          }
        } else if (d.slideTimer <= 0) {
          d.sliding = true;
          d.slideTimer = 0.65 + this.rng() * 1.4;
        }
      }

      this.nextRippleIn -= dt;
      const maxRipples = isPreview ? (tier === 2 ? 9 : 6) : (tier === 0 ? 10 : tier === 1 ? 13 : 16);
      if (this.nextRippleIn <= 0 && this.ripples.length < maxRipples) {
        this.ripples.push({
          x: w * (0.05 + this.rng() * 0.90),
          y: h * (0.72 + this.rng() * 0.25),
          age: 0,
          duration: 1.0 + this.rng() * 0.65,
          maxRx: isPreview ? 12 + this.rng() * 10 : 20 + this.rng() * 18,
          alpha: 0.26 + this.rng() * 0.12,
          doubleRing: tier >= 1,
        });
        this.nextRippleIn = isPreview
          ? (tier === 2 ? 0.15 : 0.22) + this.rng() * 0.24
          : (tier === 0 ? 0.26 : tier === 1 ? 0.20 : 0.14) + this.rng() * 0.34;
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
    const tier = intensityTier(this.config.intensity);
    const mult = intensityMultiplier(this.config.intensity) * (this.config.variant === 'preview' ? 1.12 : 1.0);

    switch (this.config.effect) {
      case 'meteors':
        this.renderMeteors(ctx, pal, palStr, mult, tier);
        break;
      case 'snow':
        this.renderSnow(ctx, pal, palStr, mult, tier);
        break;
      case 'aurora':
        this.renderAurora(ctx, pal, palStr, mult, tier);
        break;
      case 'fireflies':
        this.renderFireflies(ctx, pal, palStr, mult, tier);
        break;
      case 'rain':
        this.renderRain(ctx, pal, palStr, mult, tier);
        break;
    }
    ctx.globalAlpha = 1;
  }

  private renderMeteors(
    ctx: CanvasRenderingContext2D,
    pal: ThemePalette,
    palStr: PaletteStrings,
    mult: number,
    tier: IntensityTier,
  ): void {
    const w = this.width;
    const h = this.height;
    const variant = this.config.variant;
    const bank = this.ensureSprites();

    // Atmospheric night-sky zenith wash (pre-baked sprite, zero per-frame gradient allocations).
    const washAlpha = Math.min(0.16, 0.058 * mult);
    const washR = Math.max(w, h) * 0.78;
    const washCx = w * 0.62;
    const washCy = -h * 0.16;
    if (bank?.zenithWash) {
      ctx.globalAlpha = washAlpha;
      ctx.drawImage(bank.zenithWash, washCx - washR, washCy - washR, washR * 2, washR * 2);
    } else {
      const wash = ctx.createRadialGradient(washCx, washCy, 0, washCx, washCy, washR);
      wash.addColorStop(0, rgba(pal.zenithGlow, washAlpha));
      wash.addColorStop(0.55, rgba(pal.zenithGlow, Math.min(0.06, 0.022 * mult)));
      wash.addColorStop(1, rgba(pal.zenithGlow, 0));
      ctx.fillStyle = wash;
      ctx.fillRect(0, 0, w, h);
    }

    // Subtle diagonal Milky Way nebula veil on medium & high tiers (2 static pre-baked sprites).
    if (tier >= 1 && bank?.nebulaPrimary && bank?.nebulaSecondary) {
      const nebA = tier === 2 ? 0.11 : 0.065;
      ctx.globalAlpha = nebA;
      ctx.drawImage(bank.nebulaPrimary, w * 0.44 - w * 0.42, -h * 0.12, w * 0.92, h * 0.68);
      ctx.globalAlpha = nebA * 0.82;
      ctx.drawImage(bank.nebulaSecondary, -w * 0.12, h * 0.24, w * 0.66, h * 0.64);
    }

    // Multi-scale twinkling star field.
    const t = this.elapsed;
    const useStarSprites = !!(bank && bank.starDot.length > 0 && bank.starCross.length > 0);
    const starAlphaCap = tier === 2 ? 0.84 : tier === 1 ? 0.74 : 0.62;
    for (const s of this.stars) {
      const tw = 0.62 + 0.38 * Math.sin(t * s.twinkleSpeed + s.phase);
      const a = Math.min(starAlphaCap, s.baseAlpha * tw * mult * s.atten);
      if (a <= 0.008) continue;
      if (useStarSprites) {
        ctx.globalAlpha = a;
        if (s.cross) {
          const sprite = bank!.starCross[s.colorIdx % bank!.starCross.length];
          const size = s.r * (tier === 2 ? 7.6 : 6.8);
          ctx.drawImage(sprite, s.x - size * 0.5, s.y - size * 0.5, size, size);
        } else {
          const sprite = bank!.starDot[s.colorIdx % bank!.starDot.length];
          const size = s.r * 3.0;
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
          ctx.globalAlpha = a * 0.38;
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

    // Graceful shooting stars with needle-sharp core, fading tail, and faint stardust trail on vivid tier.
    if (this.meteors.length === 0) return;
    ctx.globalAlpha = 1;
    ctx.lineCap = 'round';
    const meteorCap = tier === 2 ? 0.96 : 0.88;
    for (const m of this.meteors) {
      const p = clamp(m.age / m.duration, 0, 1);
      const env = Math.pow(Math.sin(p * Math.PI), 0.65);
      const atten = focalAttenuation(m.x, m.y, w, h, variant);
      const alpha = Math.min(meteorCap, m.peakAlpha * env * mult * (0.86 + 0.14 * atten));
      if (alpha <= 0.01) continue;

      const speed = Math.hypot(m.vx, m.vy) || 1;
      const dx = m.vx / speed;
      const dy = m.vy / speed;
      const tailLen = m.length * (0.55 + 0.45 * env);

      if (bank?.meteorTail) {
        // Zero per-frame CanvasGradient / rgba() allocations: orient the pre-baked tail sprite from head to tail.
        const drawH = Math.max(4, m.width * 3.6);
        ctx.save();
        ctx.translate(m.x, m.y);
        ctx.rotate(Math.atan2(dy, dx));
        ctx.globalAlpha = alpha;
        ctx.drawImage(bank.meteorTail, -tailLen, -drawH * 0.5, tailLen, drawH);
        ctx.restore();
      } else {
        const tx = m.x - dx * tailLen;
        const ty = m.y - dy * tailLen;
        const grad = ctx.createLinearGradient(m.x, m.y, tx, ty);
        grad.addColorStop(0, rgba(pal.meteorHead, alpha));
        grad.addColorStop(0.18, rgba(pal.meteorTail, alpha * 0.68));
        grad.addColorStop(0.58, rgba(pal.meteorTail, alpha * 0.20));
        grad.addColorStop(1, rgba(pal.meteorTail, 0));

        ctx.globalAlpha = 1;
        ctx.strokeStyle = grad;
        ctx.lineWidth = m.width;
        ctx.beginPath();
        ctx.moveTo(m.x, m.y);
        ctx.lineTo(tx, ty);
        ctx.stroke();
      }

      // Tiny luminous head halo
      const haloR = m.width * (tier === 2 ? 5.2 : 4.2);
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

      // Faint trailing stardust embers on vivid tier (3 tiny stamped dots, negligible cost).
      if (tier === 2 && bank && bank.starDot.length > 0) {
        const dot = bank.starDot[0];
        for (let k = 1; k <= 3; k++) {
          const frac = k * 0.22;
          const jitter = Math.sin(m.sparklePhase + k * 2.4 + t * 14) * 2.2;
          const ex = m.x - dx * tailLen * frac - dy * jitter;
          const ey = m.y - dy * tailLen * frac + dx * jitter;
          ctx.globalAlpha = alpha * (0.42 - k * 0.1);
          const sz = 4.6 - k * 0.7;
          ctx.drawImage(dot, ex - sz * 0.5, ey - sz * 0.5, sz, sz);
        }
      }
    }
  }

  private renderSnow(
    ctx: CanvasRenderingContext2D,
    pal: ThemePalette,
    palStr: PaletteStrings,
    mult: number,
    tier: IntensityTier,
  ): void {
    const w = this.width;
    const h = this.height;
    const variant = this.config.variant;
    const bank = this.ensureSprites();
    const useSprites = !!(bank && bank.snowSoft.length > 0 && bank.snowCrisp.length > 0);

    // Cold winter air haze along top & bottom corners on medium/high tiers (pre-baked sprite).
    if (tier >= 1 && bank?.snowMist) {
      const mistA = tier === 2 ? 0.12 : 0.055;
      ctx.globalAlpha = mistA;
      ctx.drawImage(bank.snowMist, -w * 0.12, -h * 0.30, w * 0.68, h * 0.54);
      ctx.drawImage(bank.snowMist, w * 0.44, -h * 0.28, w * 0.68, h * 0.52);
      if (tier === 2) {
        ctx.globalAlpha = mistA * 0.85;
        ctx.drawImage(bank.snowMist, -w * 0.08, h * 0.72, w * 0.52, h * 0.44);
        ctx.drawImage(bank.snowMist, w * 0.56, h * 0.72, w * 0.52, h * 0.44);
      }
    }

    const alphaCap = tier === 2 ? 0.86 : tier === 1 ? 0.76 : 0.65;
    for (const f of this.snow) {
      const atten = focalAttenuation(f.x, f.y, w, h, variant);
      const a = Math.min(alphaCap, f.alpha * mult * atten);
      if (a <= 0.008) continue;

      ctx.globalAlpha = a;
      if (useSprites) {
        if (f.layer === 2 && bank!.snowCrystal.length > 0) {
          // Rotating 6-pointed dendrite ice crystal
          const stamp = bank!.snowCrystal[f.colorIdx % bank!.snowCrystal.length];
          const size = f.r * 3.15;
          ctx.save();
          ctx.translate(f.x, f.y);
          ctx.rotate(f.rot);
          ctx.drawImage(stamp, -size * 0.5, -size * 0.5, size, size);
          ctx.restore();
        } else if (f.layer === 3 && bank!.snowBokeh.length > 0) {
          // Soft foreground bokeh flake sweeping close to lens
          const stamp = bank!.snowBokeh[f.colorIdx % bank!.snowBokeh.length];
          const size = f.r * 3.6;
          ctx.drawImage(stamp, f.x - size * 0.5, f.y - size * 0.5, size, size);
        } else if (f.layer === 1) {
          const stamp = bank!.snowSoft[f.colorIdx % bank!.snowSoft.length];
          const size = f.r * 2.9;
          ctx.drawImage(stamp, f.x - size * 0.5, f.y - size * 0.5, size, size);
        } else {
          const stamp = bank!.snowCrisp[f.colorIdx % bank!.snowCrisp.length];
          const size = f.r * 2.55;
          ctx.drawImage(stamp, f.x - size * 0.5, f.y - size * 0.5, size, size);
        }
      } else {
        ctx.fillStyle = palStr.snow[f.colorIdx % palStr.snow.length];
        ctx.beginPath();
        ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    // Keep unused pal reference satisfied if fallback never hits it
    void pal;
  }

  private renderAurora(
    ctx: CanvasRenderingContext2D,
    pal: ThemePalette,
    palStr: PaletteStrings,
    mult: number,
    tier: IntensityTier,
  ): void {
    const w = this.width;
    const h = this.height;
    const t = this.elapsed;
    const scale = pal.auroraScale;
    const bank = this.ensureSprites();
    const useStarSprites = !!(bank && bank.starDot.length > 0);

    // High-altitude polar star dust behind the curtains.
    const starCap = tier === 2 ? 0.58 : tier === 1 ? 0.48 : 0.36;
    for (const s of this.auroraStars) {
      const tw = 0.66 + 0.34 * Math.sin(t * s.twinkleSpeed + s.phase);
      const a = Math.min(starCap, s.baseAlpha * tw * mult);
      if (a <= 0.006) continue;
      ctx.globalAlpha = a;
      if (useStarSprites) {
        const sprite = s.cross && bank!.starCross.length > 0
          ? bank!.starCross[s.colorIdx % bank!.starCross.length]
          : bank!.starDot[s.colorIdx % bank!.starDot.length];
        const size = s.r * (s.cross ? 6.4 : 2.9);
        ctx.drawImage(sprite, s.x - size * 0.5, s.y - size * 0.5, size, size);
      } else {
        ctx.fillStyle = palStr.stars[s.colorIdx % palStr.stars.length];
        ctx.beginPath();
        ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // Layered silk aurora curtains + vertical luminous rays at medium/high tiers.
    const nodesPerRibbon = this.config.variant === 'preview' ? 7 : tier === 2 ? 10 : 8;
    const ribbonCap = tier === 2 ? 0.24 : tier === 1 ? 0.19 : 0.14;
    for (const r of this.ribbons) {
      const col = pal.auroraBands[r.colorIdx % pal.auroraBands.length];
      const puff = bank?.auroraPuff[r.colorIdx % (bank.auroraPuff.length || 1)] ?? null;
      const ray = r.hasRays ? (bank?.auroraRay[r.colorIdx % (bank.auroraRay.length || 1)] ?? null) : null;
      const breathe = 0.84 + 0.16 * Math.sin(t * 0.24 + r.phase1);
      const baseAlpha = Math.min(ribbonCap, r.alpha * scale * mult * breathe);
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

        const rx = (spanW / nodesPerRibbon) * (1.85 + 0.35 * env);
        const ry = bandH * (0.58 + 0.42 * env);

        if (puff) {
          ctx.globalAlpha = nodeAlpha;
          ctx.drawImage(puff, cx - rx, cy - ry * 0.72, rx * 2, ry * 1.9);
          // Vertical curtain shimmer pillar overlaid on key wave crests
          if (ray) {
            const shimmer = 0.55 + 0.45 * Math.sin(t * 0.65 + i * 1.3 + r.phase2);
            const rayW = rx * 0.88;
            const rayH = ry * (tier === 2 ? 2.15 : 1.75);
            ctx.globalAlpha = nodeAlpha * (tier === 2 ? 0.92 : 0.62) * shimmer;
            ctx.drawImage(ray, cx - rayW * 0.5, cy - rayH * 0.56, rayW, rayH);
          }
        } else {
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

  private renderFireflies(
    ctx: CanvasRenderingContext2D,
    pal: ThemePalette,
    palStr: PaletteStrings,
    mult: number,
    tier: IntensityTier,
  ): void {
    const w = this.width;
    const h = this.height;
    const variant = this.config.variant;
    const bank = this.ensureSprites();
    const useSprites = !!(bank && bank.fireflyGlow.length > 0);
    const t = this.elapsed;

    // Warm forest night edge glow on medium/high tiers (2 pre-baked sprites).
    if (tier >= 1 && bank?.fireflyMistWarm && bank?.fireflyMistForest) {
      const mA = tier === 2 ? 0.105 : 0.048;
      ctx.globalAlpha = mA;
      ctx.drawImage(bank.fireflyMistWarm, -w * 0.14, h * 0.56, w * 0.56, h * 0.58);
      ctx.drawImage(bank.fireflyMistForest, w * 0.56, h * 0.52, w * 0.56, h * 0.62);
    }

    const alphaCap = tier === 2 ? 0.92 : tier === 1 ? 0.82 : 0.72;
    for (const orb of this.fireflies) {
      const wave = 0.5 + 0.5 * Math.sin(t * orb.pulseSpeed + orb.phase);
      // Smooth lantern breathing curve: lingers subtly dim, blooms gently warm.
      const pulse = 0.16 + 0.84 * wave * wave;
      const atten = focalAttenuation(orb.x, orb.y, w, h, variant);
      const a = Math.min(alphaCap, (orb.near ? 0.44 : 0.56) * pulse * mult * atten);
      if (a <= 0.01) continue;

      if (useSprites) {
        const stamp = bank!.fireflyGlow[orb.colorIdx % bank!.fireflyGlow.length];
        const size = orb.glowR * (1.85 + 0.42 * wave);
        // Subtle warm afterimage trail on vivid tier for living forest motion.
        if (tier === 2 && !orb.near && pulse > 0.35) {
          const trailSz = size * 0.62;
          ctx.globalAlpha = a * 0.28;
          ctx.drawImage(stamp, orb.prevX - orb.vx * 0.045 - trailSz * 0.5, orb.prevY - orb.vy * 0.045 - trailSz * 0.5, trailSz, trailSz);
        }
        ctx.globalAlpha = a;
        ctx.drawImage(stamp, orb.x - size * 0.5, orb.y - size * 0.5, size, size);
      } else {
        ctx.globalAlpha = a;
        ctx.fillStyle = palStr.fireflies[orb.colorIdx % palStr.fireflies.length];
        ctx.beginPath();
        ctx.arc(orb.x, orb.y, orb.r, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    void pal;
  }

  private renderRain(
    ctx: CanvasRenderingContext2D,
    pal: ThemePalette,
    palStr: PaletteStrings,
    mult: number,
    tier: IntensityTier,
  ): void {
    const w = this.width;
    const h = this.height;
    const variant = this.config.variant;
    const slope = -0.19;
    const bank = this.ensureSprites();
    const useRainSprites = !!(bank?.rainFar && bank?.rainNear);

    // Rainy night damp bottom mist on medium & high tiers.
    if (tier >= 1 && bank?.rainMist) {
      const mA = tier === 2 ? 0.13 : 0.06;
      ctx.globalAlpha = mA;
      ctx.drawImage(bank.rainMist, -w * 0.08, h * 0.64, w * 0.66, h * 0.52);
      ctx.drawImage(bank.rainMist, w * 0.44, h * 0.64, w * 0.66, h * 0.52);
    }

    const streakCap = tier === 2 ? 0.62 : tier === 1 ? 0.52 : 0.42;
    if (useRainSprites) {
      const spriteFar = bank!.rainFar!;
      const spriteNear = bank!.rainNear!;
      const spriteHero = bank!.rainHero ?? spriteNear;
      for (const r of this.rain) {
        const atten = focalAttenuation(r.x, r.y, w, h, variant);
        const a = Math.min(streakCap, r.alpha * mult * atten);
        if (a <= 0.008) continue;
        const sprite = r.layer === 2 ? spriteHero : r.layer === 1 ? spriteNear : spriteFar;
        const dh = r.len * 1.08;
        const dw = dh * (sprite.width / sprite.height);
        ctx.globalAlpha = a;
        ctx.drawImage(sprite, r.x - dw * 0.83, r.y - dh * 0.03, dw, dh);
      }
    } else {
      ctx.lineCap = 'round';
      for (const r of this.rain) {
        const atten = focalAttenuation(r.x, r.y, w, h, variant);
        const a = Math.min(streakCap, r.alpha * mult * atten);
        if (a <= 0.008) continue;
        const x2 = r.x + r.len * slope;
        const y2 = r.y + r.len;
        ctx.globalAlpha = a;
        ctx.strokeStyle = r.layer >= 1 ? palStr.rainHighlight : palStr.rainStreak;
        ctx.lineWidth = r.width;
        ctx.beginPath();
        ctx.moveTo(r.x, r.y);
        ctx.lineTo(x2, y2);
        ctx.stroke();
      }
    }

    // Marginal glass condensation droplets (medium/high tiers).
    if (this.droplets.length > 0) {
      for (const d of this.droplets) {
        const da = Math.min(0.72, d.alpha * (tier === 2 ? 1.15 : 0.78));
        if (da <= 0.01) continue;
        if (bank?.rainDroplet) {
          // Subtle faint wet streak behind sliding droplet on vivid tier
          if (d.sliding && tier === 2) {
            ctx.globalAlpha = da * 0.22;
            ctx.strokeStyle = palStr.rainHighlight;
            ctx.lineWidth = Math.max(0.8, d.r * 0.28);
            ctx.beginPath();
            ctx.moveTo(d.x, d.y - d.r * 1.2);
            ctx.lineTo(d.x, d.y - d.r * 6.5);
            ctx.stroke();
          }
          ctx.globalAlpha = da;
          const dw = d.r * 2.4;
          const dh = d.r * 3.0;
          ctx.drawImage(bank.rainDroplet, d.x - dw * 0.5, d.y - dh * 0.5, dw, dh);
        } else {
          ctx.globalAlpha = da;
          ctx.fillStyle = palStr.rainHighlight;
          ctx.beginPath();
          ctx.arc(d.x, d.y, d.r * 0.7, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }

    // Soft elliptical water ripples near the bottom margin (double ring on medium/high tiers).
    if (this.ripples.length > 0) {
      ctx.strokeStyle = palStr.rainRipple;
      ctx.lineWidth = 1.0;
      const rippleCap = tier === 2 ? 0.62 : tier === 1 ? 0.52 : 0.42;
      for (const rp of this.ripples) {
        const p = clamp(rp.age / rp.duration, 0, 1);
        const ease = 1 - (1 - p) * (1 - p);
        const rx = 3 + rp.maxRx * ease;
        const ry = rx * 0.28;
        const a = Math.min(rippleCap, rp.alpha * (1 - p) * mult);
        if (a <= 0.006) continue;
        ctx.globalAlpha = a;
        ctx.beginPath();
        ctx.ellipse(rp.x, rp.y, rx, ry, 0, 0, Math.PI * 2);
        ctx.stroke();

        if (rp.doubleRing && p > 0.18) {
          const p2 = clamp((p - 0.18) / 0.82, 0, 1);
          const ease2 = 1 - (1 - p2) * (1 - p2);
          const rx2 = 2 + rp.maxRx * 0.68 * ease2;
          const ry2 = rx2 * 0.28;
          ctx.globalAlpha = a * 0.58;
          ctx.beginPath();
          ctx.ellipse(rp.x, rp.y, rx2, ry2, 0, 0, Math.PI * 2);
          ctx.stroke();
        }
      }
    }
    void pal;
  }
}
