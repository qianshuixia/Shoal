import type { BackdropEffect, BackdropIntensity } from './backdrop.ts';
import { intensityMultiplier } from './backdrop.ts';
import type { UiTheme } from './theme.ts';

export type BackdropVariant = 'fullscreen' | 'preview';

export interface BackdropLedge {
  left: number;
  right: number;
  y: number;
}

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
  constellationLine: Rgb;
  meteorHead: Rgb;
  meteorTail: Rgb;
  snow: readonly Rgb[];
  snowDriftTop: Rgb;
  snowDriftMid: Rgb;
  snowDriftShadow: Rgb;
  auroraBands: readonly Rgb[];
  auroraSkirt: Rgb;
  auroraScale: number;
  fireflies: readonly Rgb[];
  fireflyTrail: Rgb;
  rainStreak: Rgb;
  rainHighlight: Rgb;
  rainRipple: Rgb;
  rainPuddle: Rgb;
}

const PALETTES: Record<UiTheme, ThemePalette> = {
  midnight: {
    zenithGlow: [92, 134, 245],
    nebulaPrimary: [96, 132, 248],
    nebulaSecondary: [152, 118, 248],
    stars: [
      [226, 240, 255],
      [186, 218, 255],
      [236, 240, 250],
      [204, 188, 255],
    ],
    constellationLine: [164, 198, 255],
    meteorHead: [248, 252, 255],
    meteorTail: [148, 200, 255],
    snow: [
      [238, 247, 255],
      [206, 232, 255],
      [250, 253, 255],
    ],
    snowDriftTop: [244, 250, 255],
    snowDriftMid: [192, 222, 248],
    snowDriftShadow: [78, 116, 162],
    auroraBands: [
      [56, 206, 248],  // glacier cyan
      [48, 232, 168],  // boreal emerald
      [142, 132, 252], // deep indigo-violet
      [104, 174, 255], // midnight sky blue
    ],
    auroraSkirt: [110, 252, 196],
    auroraScale: 1.0,
    fireflies: [
      [254, 232, 140], // soft amber
      [252, 208, 72],  // warm gold
      [167, 243, 208], // pale mint
      [255, 246, 208], // moon cream
    ],
    fireflyTrail: [252, 216, 108],
    rainStreak: [162, 208, 252],
    rainHighlight: [228, 244, 255],
    rainRipple: [156, 206, 252],
    rainPuddle: [96, 164, 228],
  },
  obsidian: {
    zenithGlow: [148, 163, 184],
    nebulaPrimary: [122, 142, 188],
    nebulaSecondary: [158, 146, 208],
    stars: [
      [244, 247, 252],
      [206, 216, 228],
      [230, 236, 244],
      [194, 204, 226],
    ],
    constellationLine: [182, 198, 224],
    meteorHead: [250, 252, 255],
    meteorTail: [192, 210, 232],
    snow: [
      [242, 247, 252],
      [216, 228, 242],
      [250, 253, 255],
    ],
    snowDriftTop: [242, 247, 252],
    snowDriftMid: [188, 206, 226],
    snowDriftShadow: [78, 94, 118],
    auroraBands: [
      [94, 234, 212],  // muted mist teal
      [147, 197, 253], // silver blue
      [172, 180, 252], // faint slate violet
      [148, 174, 204], // moonlit haze
    ],
    auroraSkirt: [132, 244, 212],
    auroraScale: 0.92,
    fireflies: [
      [254, 240, 138], // champagne gold
      [251, 191, 36],  // muted amber
      [187, 247, 208], // soft sage
      [248, 246, 240], // warm pearl
    ],
    fireflyTrail: [244, 206, 102],
    rainStreak: [188, 206, 226],
    rainHighlight: [238, 244, 252],
    rainRipple: [178, 198, 220],
    rainPuddle: [120, 152, 186],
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
  constellationLine: string;
  meteorHead: string;
  meteorTail: string;
  snow: readonly string[];
  snowDriftRim: string;
  snowDriftFill: string;
  fireflies: readonly string[];
  fireflyTrail: string;
  rainStreak: string;
  rainHighlight: string;
  rainRipple: string;
  rainPuddle: string;
  auroraSkirt: string;
}

const PALETTE_STRINGS: Record<UiTheme, PaletteStrings> = {
  midnight: {
    stars: PALETTES.midnight.stars.map(rgb),
    constellationLine: rgb(PALETTES.midnight.constellationLine),
    meteorHead: rgb(PALETTES.midnight.meteorHead),
    meteorTail: rgb(PALETTES.midnight.meteorTail),
    snow: PALETTES.midnight.snow.map(rgb),
    snowDriftRim: rgb(PALETTES.midnight.snowDriftTop),
    snowDriftFill: rgb(PALETTES.midnight.snowDriftMid),
    fireflies: PALETTES.midnight.fireflies.map(rgb),
    fireflyTrail: rgb(PALETTES.midnight.fireflyTrail),
    rainStreak: rgb(PALETTES.midnight.rainStreak),
    rainHighlight: rgb(PALETTES.midnight.rainHighlight),
    rainRipple: rgb(PALETTES.midnight.rainRipple),
    rainPuddle: rgb(PALETTES.midnight.rainPuddle),
    auroraSkirt: rgb(PALETTES.midnight.auroraSkirt),
  },
  obsidian: {
    stars: PALETTES.obsidian.stars.map(rgb),
    constellationLine: rgb(PALETTES.obsidian.constellationLine),
    meteorHead: rgb(PALETTES.obsidian.meteorHead),
    meteorTail: rgb(PALETTES.obsidian.meteorTail),
    snow: PALETTES.obsidian.snow.map(rgb),
    snowDriftRim: rgb(PALETTES.obsidian.snowDriftTop),
    snowDriftFill: rgb(PALETTES.obsidian.snowDriftMid),
    fireflies: PALETTES.obsidian.fireflies.map(rgb),
    fireflyTrail: rgb(PALETTES.obsidian.fireflyTrail),
    rainStreak: rgb(PALETTES.obsidian.rainStreak),
    rainHighlight: rgb(PALETTES.obsidian.rainHighlight),
    rainRipple: rgb(PALETTES.obsidian.rainRipple),
    rainPuddle: rgb(PALETTES.obsidian.rainPuddle),
    auroraSkirt: rgb(PALETTES.obsidian.auroraSkirt),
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
// while letting margins, headers, ledges, and ground scenes read clearly — never a hard cutout.
export function focalAttenuation(x: number, y: number, w: number, h: number, variant: BackdropVariant): number {
  if (variant === 'preview' || w <= 0 || h <= 0) return 1;
  const nx = (x / w - 0.56) / 0.42;
  const ny = (y / h - 0.52) / 0.44;
  const d2 = nx * nx + ny * ny;
  if (d2 >= 1) return 1;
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

interface Constellation {
  nodes: readonly { x: number; y: number; r: number }[];
  edges: readonly [number, number][];
  phase: number;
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
  sparkTimer: number;
}

interface MeteorSpark {
  active: boolean;
  x: number;
  y: number;
  vx: number;
  vy: number;
  age: number;
  duration: number;
  size: number;
  alpha: number;
}

interface SnowFlake {
  x: number;
  y: number;
  // 0: distant fine snow, 1: mid snow flake, 2: rotating hex ice crystal, 3: near foreground bokeh flake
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

interface SettledSnowFlake {
  active: boolean;
  x: number;
  y: number;
  r: number;
  age: number;
  duration: number;
  alpha: number;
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
  // Short ring buffer for smooth luminous flight arc (zero allocations)
  trailX: Float32Array;
  trailY: Float32Array;
  trailHead: number;
  trailCount: number;
  trailSampleAcc: number;
  // Perching behavior on UI ledges / bottom foliage
  perchTimer: number;
  perchCooldown: number;
  perched: boolean;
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

interface RainSplash {
  active: boolean;
  x: number;
  y: number;
  vx: number;
  vy: number;
  age: number;
  duration: number;
  size: number;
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
  trailX: Float32Array;
  trailY: Float32Array;
  trailCount: number;
  trailAcc: number;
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
  snowSettled: HTMLCanvasElement | null;
  fireflyGlow: HTMLCanvasElement[];
  auroraPuff: HTMLCanvasElement[];
  auroraRay: HTMLCanvasElement[];
  auroraSkirtRay: HTMLCanvasElement | null;
  rainFar: HTMLCanvasElement | null;
  rainNear: HTMLCanvasElement | null;
  rainHero: HTMLCanvasElement | null;
  rainDroplet: HTMLCanvasElement | null;
  rainPuddleSheen: HTMLCanvasElement | null;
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
  const glow = ctx.createRadialGradient(half, half, 0, half, half, half * 0.72);
  glow.addColorStop(0, rgba(col, 0.95));
  glow.addColorStop(0.32, rgba(col, 0.34));
  glow.addColorStop(1, rgba(col, 0));
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = rgb(col);
  ctx.beginPath();
  ctx.arc(half, half, 2.7, 0, Math.PI * 2);
  ctx.fill();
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
  grad.addColorStop(0.18, rgba(tailCol, 0.72));
  grad.addColorStop(0.58, rgba(tailCol, 0.24));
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

// Pre-baked soft 6-pointed ice crystal glint sprite (delicate translucent frost, never emoji-like).
function makeSnowCrystalSprite(col: Rgb): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  const size = 28;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  const half = size / 2;
  const arm = half - 5;

  const halo = ctx.createRadialGradient(half, half, 0, half, half, half);
  halo.addColorStop(0, rgba(col, 0.42));
  halo.addColorStop(0.45, rgba(col, 0.16));
  halo.addColorStop(0.78, rgba(col, 0.04));
  halo.addColorStop(1, rgba(col, 0));
  ctx.fillStyle = halo;
  ctx.fillRect(0, 0, size, size);

  ctx.save();
  ctx.translate(half, half);
  ctx.strokeStyle = rgba(col, 0.52);
  ctx.lineCap = 'round';
  ctx.lineWidth = 0.9;
  for (let i = 0; i < 6; i++) {
    ctx.save();
    ctx.rotate((i * Math.PI) / 3);
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(0, -arm);
    ctx.moveTo(0, -arm * 0.58);
    ctx.lineTo(-arm * 0.22, -arm * 0.76);
    ctx.moveTo(0, -arm * 0.58);
    ctx.lineTo(arm * 0.22, -arm * 0.76);
    ctx.stroke();
    ctx.restore();
  }
  ctx.fillStyle = rgba(col, 0.62);
  ctx.beginPath();
  ctx.arc(0, 0, 1.35, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
  return c;
}

// Pre-baked soft feathery snow dab for flakes resting and gently melting on UI ledges.
function makeSettledSnowSprite(topCol: Rgb, shadowCol: Rgb): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  const w = 24;
  const h = 12;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  const grad = ctx.createRadialGradient(w * 0.5, h * 0.52, 0.5, w * 0.5, h * 0.62, w * 0.46);
  grad.addColorStop(0, rgba(topCol, 0.76));
  grad.addColorStop(0.48, rgba(shadowCol, 0.36));
  grad.addColorStop(1, rgba(shadowCol, 0));
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.ellipse(w * 0.5, h * 0.65, w * 0.44, h * 0.36, 0, Math.PI, Math.PI * 2);
  ctx.ellipse(w * 0.5, h * 0.65, w * 0.44, h * 0.18, 0, 0, Math.PI);
  ctx.fill();
  return c;
}

// Pre-baked vertical boreal curtain light beam with crisp lower luminous skirt (authentic aurora emission profile).
function makeAuroraRaySprite(col: Rgb, skirtCol?: Rgb): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  const w = 48;
  const h = 156;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');
  if (!ctx) return null;

  const vGrad = ctx.createLinearGradient(0, 0, 0, h);
  vGrad.addColorStop(0, rgba(col, 0));
  vGrad.addColorStop(0.22, rgba(col, 0.22));
  vGrad.addColorStop(0.58, rgba(col, 0.64));
  vGrad.addColorStop(0.76, rgba(skirtCol ?? col, 0.94));
  vGrad.addColorStop(0.88, rgba(skirtCol ?? col, 0.34));
  vGrad.addColorStop(1, rgba(col, 0));
  ctx.fillStyle = vGrad;
  ctx.fillRect(0, 0, w, h);

  ctx.globalCompositeOperation = 'destination-in';
  const hGrad = ctx.createLinearGradient(0, 0, w, 0);
  hGrad.addColorStop(0, 'rgba(0,0,0,0)');
  hGrad.addColorStop(0.28, 'rgba(0,0,0,0.62)');
  hGrad.addColorStop(0.5, 'rgba(0,0,0,1)');
  hGrad.addColorStop(0.72, 'rgba(0,0,0,0.62)');
  hGrad.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = hGrad;
  ctx.fillRect(0, 0, w, h);
  return c;
}

function makeRainStreakSprite(streakCol: Rgb, tipCol: Rgb, widthPx: number, w = 24, h = 64): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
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

// Pre-baked translucent glass condensation raindrop with dark upper rim, bright lower meniscus & specular pinpoint.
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

  const body = ctx.createRadialGradient(cx, cy + 1.5, 1, cx, cy, ry * 1.15);
  body.addColorStop(0, rgba(col, 0.16));
  body.addColorStop(0.68, rgba(col, 0.30));
  body.addColorStop(0.92, rgba(hi, 0.68));
  body.addColorStop(1, rgba(hi, 0));
  ctx.fillStyle = body;
  ctx.beginPath();
  ctx.ellipse(cx, cy, rx * 1.12, ry * 1.08, 0, 0, Math.PI * 2);
  ctx.fill();

  ctx.strokeStyle = rgba(hi, 0.92);
  ctx.lineWidth = 1.3;
  ctx.beginPath();
  ctx.ellipse(cx, cy + 0.5, rx * 0.78, ry * 0.76, 0, Math.PI * 0.18, Math.PI * 0.82);
  ctx.stroke();

  ctx.fillStyle = 'rgba(255,255,255,0.95)';
  ctx.beginPath();
  ctx.arc(cx - 2.1, cy - 2.8, 1.4, 0, Math.PI * 2);
  ctx.fill();
  return c;
}

// Pre-baked horizontal wet puddle sheen band stretched at bottom edge during rain.
function makeRainPuddleSprite(col: Rgb, hi: Rgb): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  const w = 256;
  const h = 48;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, rgba(col, 0));
  g.addColorStop(0.35, rgba(col, 0.12));
  g.addColorStop(0.75, rgba(col, 0.30));
  g.addColorStop(1, rgba(hi, 0.44));
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);

  // Subtle horizontal wet reflection streaks on the water surface
  ctx.fillStyle = rgba(hi, 0.24);
  ctx.fillRect(24, h * 0.62, 54, 1.2);
  ctx.fillRect(118, h * 0.74, 72, 1.2);
  ctx.fillRect(198, h * 0.58, 38, 1);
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
  const snowSettled = makeSettledSnowSprite(pal.snowDriftTop, pal.snowDriftMid);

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
    const ray = makeAuroraRaySprite(col, pal.auroraSkirt);
    if (ray) auroraRay.push(ray);
  }
  const auroraSkirtRay = makeAuroraRaySprite(pal.auroraSkirt, pal.auroraSkirt);

  const rainFar = makeRainStreakSprite(pal.rainStreak, pal.rainStreak, 1.5, 24, 64);
  const rainNear = makeRainStreakSprite(pal.rainStreak, pal.rainHighlight, 2.2, 28, 84);
  const rainHero = makeRainStreakSprite(pal.rainHighlight, [242, 249, 255], 2.7, 34, 112);
  const rainDroplet = makeRainDropletSprite(pal.rainStreak, pal.rainHighlight);
  const rainPuddleSheen = makeRainPuddleSprite(pal.rainPuddle, pal.rainHighlight);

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
    snowSettled,
    fireflyGlow,
    auroraPuff,
    auroraRay,
    auroraSkirtRay,
    rainFar,
    rainNear,
    rainHero,
    rainDroplet,
    rainPuddleSheen,
  };
}

const SNOW_BUCKET_PX = 14;
const MAX_SETTLED_SNOW = 38;
const MAX_RAIN_SPLASHES = 48;
const MAX_METEOR_SPARKS = 28;
const FIREFLY_TRAIL_LEN = 6;
const DROPLET_TRAIL_LEN = 8;

export class BackdropEngine {
  private width = 0;
  private height = 0;
  private elapsed = 0;
  private config: BackdropRenderConfig;
  private rng = mulberry32(0x5a7f319d);
  private sprites: SpriteBank | null = null;

  // Cached UI horizontal ledges (topbar edge, pane tops, visible project card roofs) for physical landing/splash/perching.
  private ledges: BackdropLedge[] = [];

  // Meteors state
  private stars: StarParticle[] = [];
  private constellations: Constellation[] = [];
  private meteors: MeteorBolt[] = [];
  private meteorSparks: MeteorSpark[] = [];
  private nextMeteorIn = 0.6;

  // Snow state + live ground snowdrift heightmap + ledge-settled snow pool
  private snow: SnowFlake[] = [];
  private snowDrift: Float32Array = new Float32Array(0);
  private snowDriftCap: Float32Array = new Float32Array(0);
  private settledSnow: SettledSnowFlake[] = [];
  private cachedSnowDriftGrad: CanvasGradient | null = null;
  private cachedSnowDriftCtx: CanvasRenderingContext2D | null = null;
  private cachedSnowDriftH = 0;
  private cachedSnowDriftTheme: UiTheme | null = null;

  // Aurora state
  private ribbons: AuroraRibbon[] = [];
  private auroraStars: StarParticle[] = [];

  // Fireflies state
  private fireflies: FireflyOrb[] = [];

  // Rain state + ledge/ground splash pool + sliding glass droplets with trails
  private rain: RainStreak[] = [];
  private ripples: RainRipple[] = [];
  private splashes: RainSplash[] = [];
  private droplets: GlassDroplet[] = [];
  private nextRippleIn = 0.4;

  constructor(initial: BackdropRenderConfig) {
    this.config = { ...initial };
    this.initPools();
  }

  private initPools(): void {
    this.settledSnow = Array.from({ length: MAX_SETTLED_SNOW }, () => ({
      active: false, x: 0, y: 0, r: 0, age: 0, duration: 1, alpha: 0,
    }));
    this.splashes = Array.from({ length: MAX_RAIN_SPLASHES }, () => ({
      active: false, x: 0, y: 0, vx: 0, vy: 0, age: 0, duration: 0.4, size: 1, alpha: 0,
    }));
    this.meteorSparks = Array.from({ length: MAX_METEOR_SPARKS }, () => ({
      active: false, x: 0, y: 0, vx: 0, vy: 0, age: 0, duration: 0.4, size: 1, alpha: 0,
    }));
  }

  public getConfig(): BackdropRenderConfig {
    return this.config;
  }

  public setLedges(ledges: readonly BackdropLedge[]): void {
    this.ledges = ledges.slice(0, 10);
  }

  public setConfig(next: BackdropRenderConfig): void {
    const effectChanged = next.effect !== this.config.effect;
    const intensityChanged = next.intensity !== this.config.intensity;
    const variantChanged = next.variant !== this.config.variant;
    const themeChanged = next.theme !== this.config.theme;
    const rmChanged = Boolean(next.reducedMotion) !== Boolean(this.config.reducedMotion);
    this.config = { ...next };
    if (themeChanged) {
      this.sprites = null;
      this.cachedSnowDriftGrad = null;
    }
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
    this.cachedSnowDriftGrad = null;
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

  private buildConstellations(w: number, h: number, tier: IntensityTier, variant: BackdropVariant): Constellation[] {
    if (tier === 0) return [];
    const list: Constellation[] = [];
    // Curated Cassiopeia-inspired W arc in upper-right sky
    const c1Nodes = [
      { x: w * 0.72, y: h * 0.15, r: 2.1 },
      { x: w * 0.77, y: h * 0.21, r: 2.4 },
      { x: w * 0.82, y: h * 0.16, r: 2.0 },
      { x: w * 0.87, y: h * 0.23, r: 2.5 },
      { x: w * 0.92, y: h * 0.17, r: 2.2 },
    ];
    list.push({
      nodes: c1Nodes,
      edges: [[0, 1], [1, 2], [2, 3], [3, 4]],
      phase: 0.6,
    });

    if (tier === 2 && variant === 'fullscreen') {
      // Big Dipper / Northern Crown inspired constellation along lower-right sky margin
      const c2Nodes = [
        { x: w * 0.76, y: h * 0.68, r: 2.0 },
        { x: w * 0.81, y: h * 0.72, r: 2.2 },
        { x: w * 0.86, y: h * 0.71, r: 1.9 },
        { x: w * 0.90, y: h * 0.76, r: 2.4 },
        { x: w * 0.94, y: h * 0.73, r: 2.0 },
        { x: w * 0.92, y: h * 0.82, r: 2.2 },
        { x: w * 0.87, y: h * 0.81, r: 1.9 },
      ];
      list.push({
        nodes: c2Nodes,
        edges: [[0, 1], [1, 2], [2, 3], [3, 4], [4, 5], [5, 6], [6, 3]],
        phase: 2.4,
      });

      // Small delicate triangle asterism over upper-left sidebar header zone
      const c3Nodes = [
        { x: w * 0.08, y: h * 0.14, r: 1.9 },
        { x: w * 0.14, y: h * 0.11, r: 2.2 },
        { x: w * 0.16, y: h * 0.19, r: 1.8 },
      ];
      list.push({
        nodes: c3Nodes,
        edges: [[0, 1], [1, 2], [2, 0]],
        phase: 4.1,
      });
    }
    return list;
  }

  private initSnowDrift(w: number, h: number, tier: IntensityTier, variant: BackdropVariant): void {
    if (tier === 0) {
      this.snowDrift = new Float32Array(0);
      this.snowDriftCap = new Float32Array(0);
      return;
    }
    const cols = Math.max(8, Math.ceil(w / SNOW_BUCKET_PX) + 1);
    this.snowDrift = new Float32Array(cols);
    this.snowDriftCap = new Float32Array(cols);
    const isPrev = variant === 'preview';
    const scale = isPrev ? 0.45 : 1;
    for (let i = 0; i < cols; i++) {
      const u = cols > 1 ? i / (cols - 1) : 0.5;
      // Keep bottom-left sidebar dock area (u < 0.22) low & crisp so status icons stay clear; build fuller natural drifts across center-right & right corner.
      const leftDockZone = !isPrev && u < 0.22;
      const rightCornerBias = Math.pow(clamp((u - 0.35) / 0.65, 0, 1), 1.9);
      const leftCornerBias = Math.pow(clamp((0.28 - u) / 0.28, 0, 1), 2.1);
      const edgeBias = leftDockZone ? leftCornerBias * 0.28 : rightCornerBias + leftCornerBias * 0.45;
      const wave =
        Math.sin(u * Math.PI * 3.4 + 0.4) * (leftDockZone ? 0.9 : 2.6) +
        Math.sin(u * Math.PI * 7.8 + 1.8) * (leftDockZone ? 0.4 : 1.2);
      const base = tier === 2
        ? (leftDockZone ? 3.5 + edgeBias * 5.0 + wave : 6.0 + edgeBias * 22.0 + wave) * scale
        : (leftDockZone ? 2.0 + edgeBias * 2.5 : 3.0 + edgeBias * 8.0 + wave * 0.55) * scale;
      const cap = tier === 2
        ? (leftDockZone ? 7.5 + edgeBias * 4.5 : 14.0 + edgeBias * 26.0 + wave) * scale
        : (leftDockZone ? 4.5 + edgeBias * 3.0 : 6.5 + edgeBias * 12.0 + wave * 0.6) * scale;
      const maxAllow = h * (isPrev ? 0.16 : 0.065);
      this.snowDrift[i] = clamp(base, 1.5 * scale, maxAllow);
      this.snowDriftCap[i] = clamp(cap, this.snowDrift[i] + 1.5 * scale, maxAllow * 1.25);
    }
  }

  private spawnSettledSnow(x: number, y: number, r: number): void {
    for (let i = 0; i < this.settledSnow.length; i++) {
      const slot = this.settledSnow[i];
      if (!slot.active) {
        slot.active = true;
        slot.x = x;
        slot.y = y;
        slot.r = clamp(r * 1.25, 1.8, 4.4);
        slot.age = 0;
        slot.duration = 2.8 + this.rng() * 3.6;
        slot.alpha = 0.28 + this.rng() * 0.18;
        return;
      }
    }
  }

  private spawnRainSplash(x: number, y: number, count: number, strength = 1): void {
    let spawned = 0;
    for (let i = 0; i < this.splashes.length && spawned < count; i++) {
      const sp = this.splashes[i];
      if (!sp.active) {
        const angle = -Math.PI * (0.16 + this.rng() * 0.68); // upward fan
        const speed = (38 + this.rng() * 68) * strength;
        sp.active = true;
        sp.x = x + (this.rng() - 0.5) * 3;
        sp.y = y;
        sp.vx = Math.cos(angle) * speed;
        sp.vy = Math.sin(angle) * speed;
        sp.age = 0;
        sp.duration = 0.24 + this.rng() * 0.22;
        sp.size = (0.9 + this.rng() * 1.15) * (strength > 0.9 ? 1 : 0.82);
        sp.alpha = 0.55 + this.rng() * 0.35;
        spawned++;
      }
    }
  }

  private spawnMeteorSpark(x: number, y: number, vx: number, vy: number): void {
    for (let i = 0; i < this.meteorSparks.length; i++) {
      const sp = this.meteorSparks[i];
      if (!sp.active) {
        sp.active = true;
        sp.x = x;
        sp.y = y;
        sp.vx = vx * 0.14 + (this.rng() - 0.5) * 44;
        sp.vy = vy * 0.14 + (this.rng() - 0.5) * 44 + 14;
        sp.age = 0;
        sp.duration = 0.28 + this.rng() * 0.34;
        sp.size = 1.6 + this.rng() * 2.1;
        sp.alpha = 0.55 + this.rng() * 0.35;
        return;
      }
    }
  }

  private rebuildScene(): void {
    const { effect, variant, intensity } = this.config;
    const tier = intensityTier(intensity);
    const w = this.width;
    const h = this.height;
    const area = w * h;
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
    this.constellations = [];
    this.meteors = [];
    this.snow = [];
    this.ribbons = [];
    this.auroraStars = [];
    this.fireflies = [];
    this.rain = [];
    this.ripples = [];
    this.droplets = [];
    this.snowDrift = new Float32Array(0);
    this.snowDriftCap = new Float32Array(0);
    for (const s of this.settledSnow) s.active = false;
    for (const sp of this.splashes) sp.active = false;
    for (const ms of this.meteorSparks) ms.active = false;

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
        const sy = this.rng() * h * (variant === 'preview' ? 1 : 0.94);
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
      this.constellations = this.buildConstellations(w, h, tier, variant);
      if (this.config.reducedMotion) {
        this.meteors.push(this.createMeteor(true, 0));
        if (tier >= 1) this.meteors.push(this.createMeteor(true, 1));
      } else {
        this.nextMeteorIn = variant === 'preview' ? 0.14 : tier === 2 ? 0.24 : 0.42;
      }
      return;
    }

    if (effect === 'snow') {
      this.initSnowDrift(w, h, tier, variant);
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
          layer = p < 0.52 ? 0 : p < 0.88 ? 1 : 3;
        } else if (tier === 1) {
          layer = p < 0.46 ? 0 : p < 0.82 ? 1 : p < 0.86 ? 2 : 3;
        } else {
          layer = p < 0.44 ? 0 : p < 0.78 ? 1 : p < 0.84 ? 2 : 3;
        }
        const r = layer === 0
          ? (0.85 + this.rng() * 0.55) * scale
          : layer === 1
            ? (1.55 + this.rng() * 1.05) * scale
            : layer === 2
              ? (2.2 + this.rng() * 1.1) * scale
              : (3.4 + this.rng() * 2.4) * scale;
        const vy = layer === 0
          ? 14 + this.rng() * 9
          : layer === 1
            ? 24 + this.rng() * 12
            : layer === 2
              ? 26 + this.rng() * 11
              : 38 + this.rng() * 15;
        const alpha = layer === 0
          ? 0.20 + this.rng() * 0.16
          : layer === 1
            ? 0.30 + this.rng() * 0.18
            : layer === 2
              ? 0.22 + this.rng() * 0.14
              : 0.15 + this.rng() * 0.11;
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
      // Seed a few initial resting flakes on known ledges so even frame 1 / reducedMotion looks lived-in.
      if (tier >= 1 && this.ledges.length > 0) {
        const seedCount = tier === 2 ? 14 : 6;
        for (let i = 0; i < seedCount; i++) {
          const lg = this.ledges[i % this.ledges.length];
          if (lg.right - lg.left < 24) continue;
          const sx = lg.left + 10 + this.rng() * (lg.right - lg.left - 20);
          this.spawnSettledSnow(sx, lg.y, 1.8 + this.rng() * 1.4);
        }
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
          alpha: 0.065,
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
          alpha: 0.058,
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
          alpha: 0.052,
          colorIdx: 2,
          xCenter: 0.52,
          xSpan: 0.86,
          hasRays: tier === 2,
        },
      ];
      if (tier >= 1) {
        this.ribbons.push({
          yRatio: 0.27,
          heightRatio: 0.36,
          ampRatio: 0.055,
          freq1: 1.5,
          freq2: 2.8,
          speed1: -0.12,
          speed2: -0.14,
          phase1: 1.1,
          phase2: 4.4,
          alpha: 0.046,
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
          cross: tier === 2 && this.rng() < 0.14,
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
        const near = tier >= 1 && this.rng() < (tier === 2 ? 0.20 : 0.12);
        let x = this.rng() * w;
        let y = this.rng() * h;
        // Bias toward bottom meadow & side edges so fireflies feel rising from grass and forest margins.
        if (variant === 'fullscreen' && (near || i % 3 !== 0)) {
          const edge = this.rng();
          if (edge < 0.42) y = h * (0.64 + this.rng() * 0.34);
          else if (edge < 0.76) x = this.rng() < 0.5 ? this.rng() * w * 0.28 : w * (0.72 + this.rng() * 0.28);
        }
        const angle = this.rng() * Math.PI * 2;
        const speed = (variant === 'preview' ? 11 : 14) + this.rng() * (near ? 10 : 16);
        const baseR = (variant === 'preview' ? 1.15 : 1.35) + this.rng() * 0.85;
        const r = near ? baseR * 1.18 : baseR;
        const trailX = new Float32Array(FIREFLY_TRAIL_LEN);
        const trailY = new Float32Array(FIREFLY_TRAIL_LEN);
        trailX.fill(x);
        trailY.fill(y);
        this.fireflies.push({
          x,
          y,
          vx: Math.cos(angle) * speed,
          vy: Math.sin(angle) * speed,
          angle,
          turnSpeed: (this.rng() - 0.5) * 0.9,
          speed,
          r,
          glowR: r * (near ? 5.6 + this.rng() * 2.0 : 5.0 + this.rng() * 2.2),
          pulseSpeed: 0.72 + this.rng() * 0.95,
          phase: this.rng() * Math.PI * 2,
          colorIdx: Math.floor(this.rng() * 4),
          near,
          trailX,
          trailY,
          trailHead: 0,
          trailCount: 1,
          trailSampleAcc: 0,
          perchTimer: 0,
          perchCooldown: 1.5 + this.rng() * 5.0,
          perched: false,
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

      if (tier >= 1) {
        const dropCount = variant === 'preview' ? (tier === 2 ? 7 : 4) : (tier === 2 ? 15 : 7);
        for (let i = 0; i < dropCount; i++) {
          const leftSide = i % 2 === 0;
          const margin = variant === 'preview' ? 0.18 : 0.10;
          const dx = leftSide
            ? w * (0.01 + this.rng() * margin)
            : w * (1 - 0.01 - this.rng() * margin);
          const dy = h * (0.06 + this.rng() * 0.82);
          const trailX = new Float32Array(DROPLET_TRAIL_LEN);
          const trailY = new Float32Array(DROPLET_TRAIL_LEN);
          trailX[0] = dx;
          trailY[0] = dy;
          this.droplets.push({
            x: dx,
            y: dy,
            r: (variant === 'preview' ? 2.4 : 3.2) + this.rng() * (tier === 2 ? 3.2 : 1.8),
            alpha: 0.34 + this.rng() * 0.30,
            slideSpeed: 22 + this.rng() * 34,
            slideTimer: 1.0 + this.rng() * 3.8,
            sliding: tier === 2 && i % 3 === 0,
            wobblePhase: this.rng() * Math.PI * 2,
            trailX,
            trailY,
            trailCount: 1,
            trailAcc: 0,
          });
        }
      }

      const seedRipples = tier === 2 ? 5 : 2;
      for (let i = 0; i < seedRipples; i++) {
        const rx = w * (0.10 + (i / Math.max(1, seedRipples)) * 0.80 + this.rng() * 0.06);
        const ry = h - (variant === 'preview' ? 6 + this.rng() * 12 : 8 + this.rng() * 24);
        this.ripples.push({
          x: rx,
          y: ry,
          age: 0.14 + this.rng() * 0.55,
          duration: 1.1 + this.rng() * 0.45,
          maxRx: variant === 'preview' ? 13 + this.rng() * 7 : 22 + this.rng() * 18,
          alpha: 0.32 + this.rng() * 0.10,
          doubleRing: tier >= 1,
        });
        if (tier >= 1) this.spawnRainSplash(rx, ry, 2, 0.85);
      }
      this.nextRippleIn = tier === 2 ? 0.12 : 0.22;
    }
  }

  private createMeteor(staticPose = false, poseIndex = 0): MeteorBolt {
    const w = this.width;
    const h = this.height;
    const isPreview = this.config.variant === 'preview';
    const tier = intensityTier(this.config.intensity);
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
      sparkTimer: 0.04,
    };
  }

  public step(dtSec: number): void {
    if (this.config.effect === 'none' || this.config.reducedMotion) return;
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
        if (tier >= 1) {
          m.sparkTimer -= dt;
          if (m.sparkTimer <= 0) {
            m.sparkTimer = tier === 2 ? 0.055 : 0.095;
            this.spawnMeteorSpark(m.x, m.y, m.vx, m.vy);
          }
        }
        if (m.age >= m.duration || m.x < -m.length - 40 || m.y > h + m.length + 40) {
          this.meteors.splice(i, 1);
        }
      }
      for (const sp of this.meteorSparks) {
        if (!sp.active) continue;
        sp.age += dt;
        if (sp.age >= sp.duration) {
          sp.active = false;
          continue;
        }
        sp.x += sp.vx * dt;
        sp.y += sp.vy * dt;
        sp.vx *= 0.96;
        sp.vy *= 0.96;
      }
      return;
    }

    if (this.config.effect === 'snow') {
      // Gentle cohesive winter breeze drifting softly to the right with slow breathing gusts.
      const gust = tier === 2 ? Math.sin(this.elapsed * 0.28) * 14 : tier === 1 ? Math.sin(this.elapsed * 0.22) * 10 : 0;
      const globalWind = (tier === 2 ? 20 : tier === 1 ? 15 : 10) + Math.sin(this.elapsed * 0.14) * 7 + gust;
      const hasDrift = this.snowDrift.length > 1;
      const ledges = tier >= 1 ? this.ledges : [];

      for (const f of this.snow) {
        const prevY = f.y;
        const layerWind = f.layer === 0 ? 0.52 : f.layer === 1 ? 0.95 : f.layer === 2 ? 1.05 : 1.38;
        const sway = Math.sin(this.elapsed * f.driftFreq + f.phase) * f.driftAmp * 0.42;
        f.x += (globalWind * layerWind + sway) * dt;
        f.y += f.vy * dt;
        if (f.layer === 2) f.rot += f.rotSpeed * dt;

        // Check physical landing on UI window ledges / card roofs (probabilistic so snow passes over most panels naturally).
        let landed = false;
        if (ledges.length > 0 && f.layer >= 1 && f.layer <= 2) {
          for (let li = 0; li < ledges.length; li++) {
            const lg = ledges[li];
            if (prevY <= lg.y && f.y >= lg.y && f.x >= lg.left + 8 && f.x <= lg.right - 8) {
              if (this.rng() < (tier === 2 ? 0.24 : 0.12)) {
                this.spawnSettledSnow(f.x, lg.y, f.r);
                landed = true;
                break;
              }
            }
          }
        }

        // Check landing on bottom snowdrift heightmap -> gently raises local drift with natural slope relaxation.
        if (!landed && hasDrift) {
          const col = clamp(Math.floor(f.x / SNOW_BUCKET_PX), 0, this.snowDrift.length - 1);
          const surfaceY = h - this.snowDrift[col];
          if (f.y >= surfaceY) {
            const gain = (f.layer === 0 ? 0.12 : f.layer === 1 ? 0.24 : 0.34) * (isPreview ? 0.6 : 1);
            this.snowDrift[col] = Math.min(this.snowDriftCap[col], this.snowDrift[col] + gain);
            // Smooth avalanche relaxation with immediate neighbors so drifts remain pillowy & organic.
            if (col > 0) {
              const diff = this.snowDrift[col] - this.snowDrift[col - 1];
              if (diff > 2.2) {
                this.snowDrift[col] -= diff * 0.25;
                this.snowDrift[col - 1] = Math.min(this.snowDriftCap[col - 1], this.snowDrift[col - 1] + diff * 0.25);
              }
            }
            if (col + 1 < this.snowDrift.length) {
              const diff = this.snowDrift[col] - this.snowDrift[col + 1];
              if (diff > 2.2) {
                this.snowDrift[col] -= diff * 0.25;
                this.snowDrift[col + 1] = Math.min(this.snowDriftCap[col + 1], this.snowDrift[col + 1] + diff * 0.25);
              }
            }
            landed = true;
          }
        }

        const pad = f.r * 2.4 + 6;
        if (landed || f.y > h + pad) {
          f.y = -pad;
          f.x = this.rng() * w;
        }
        if (f.x > w + pad) f.x = -pad;
        else if (f.x < -pad) f.x = w + pad;
      }

      // Advance ledge-settled snow dabs (rest gently then melt away).
      for (const s of this.settledSnow) {
        if (!s.active) continue;
        s.age += dt;
        if (s.age >= s.duration) s.active = false;
      }
      return;
    }

    if (this.config.effect === 'fireflies') {
      const pad = 32;
      const ledges = tier === 2 ? this.ledges : [];
      for (const orb of this.fireflies) {
        if (orb.perched) {
          orb.perchTimer -= dt;
          if (orb.perchTimer <= 0) {
            orb.perched = false;
            orb.perchCooldown = 4.0 + this.rng() * 7.0;
            // Lift gently upward when taking off from a card ledge or bottom blade.
            orb.angle = -Math.PI * (0.2 + this.rng() * 0.6);
          }
          continue;
        }

        if (orb.perchCooldown > 0) orb.perchCooldown -= dt;
        orb.turnSpeed += (this.rng() - 0.5) * 1.15 * dt;
        orb.turnSpeed = clamp(orb.turnSpeed, -0.78, 0.78);
        orb.angle += orb.turnSpeed * dt;
        orb.vx = Math.cos(orb.angle) * orb.speed;
        orb.vy = Math.sin(orb.angle) * orb.speed;
        const prevY = orb.y;
        orb.x += orb.vx * dt;
        orb.y += orb.vy * dt;

        // Record smooth luminous arc trail samples (ring buffer, zero allocation).
        orb.trailSampleAcc += dt;
        if (orb.trailSampleAcc >= 0.045) {
          orb.trailSampleAcc = 0;
          orb.trailHead = (orb.trailHead + 1) % FIREFLY_TRAIL_LEN;
          orb.trailX[orb.trailHead] = orb.x;
          orb.trailY[orb.trailHead] = orb.y;
          if (orb.trailCount < FIREFLY_TRAIL_LEN) orb.trailCount++;
        }

        // Occasionally perch on a UI card roof or bottom grass rim on vivid tier.
        if (tier === 2 && !orb.near && orb.perchCooldown <= 0) {
          let landedOnLedge = false;
          for (let li = 0; li < ledges.length; li++) {
            const lg = ledges[li];
            if (Math.abs(orb.y - lg.y) <= 5 && prevY <= lg.y + 5 && orb.x >= lg.left + 12 && orb.x <= lg.right - 12) {
              if (this.rng() < 0.22) {
                orb.y = lg.y - 1.5;
                orb.perched = true;
                orb.perchTimer = 2.2 + this.rng() * 3.2;
                orb.trailCount = 1;
                landedOnLedge = true;
                break;
              }
            }
          }
          if (!landedOnLedge && orb.y >= h - 18 && orb.y <= h - 6 && this.rng() < 0.08) {
            orb.perched = true;
            orb.perchTimer = 2.0 + this.rng() * 3.0;
            orb.trailCount = 1;
          }
        }

        if (orb.x < -pad) { orb.x = w + pad; orb.trailCount = 1; }
        else if (orb.x > w + pad) { orb.x = -pad; orb.trailCount = 1; }
        if (orb.y < -pad) { orb.y = h + pad; orb.trailCount = 1; }
        else if (orb.y > h + pad) { orb.y = -pad; orb.trailCount = 1; }
      }
      return;
    }

    if (this.config.effect === 'rain') {
      const slope = -0.19;
      const ledges = tier >= 1 ? this.ledges : [];
      const puddleY = h - (isPreview ? 7 : 12);
      for (const r of this.rain) {
        const prevY = r.y;
        r.x += r.speed * slope * dt;
        r.y += r.speed * dt;
        const tipX = r.x + r.len * slope;
        const tipY = r.y + r.len;

        // Rain hitting UI ledges (topbar / card roofs / pane tops) kicks up crisp upward micro-splashes.
        let hit = false;
        if (ledges.length > 0 && r.layer >= 1) {
          for (let li = 0; li < ledges.length; li++) {
            const lg = ledges[li];
            if (prevY + r.len <= lg.y && tipY >= lg.y && tipX >= lg.left + 6 && tipX <= lg.right - 6) {
              if (this.rng() < (tier === 2 ? 0.22 : 0.10)) {
                this.spawnRainSplash(tipX, lg.y, tier === 2 ? 3 : 2, 0.82);
                hit = true;
                break;
              }
            }
          }
        }

        // Rain hitting bottom puddle surface triggers micro-splash + expanding double-ring ripple.
        if (!hit && tipY >= puddleY) {
          if (tier >= 1 && r.layer >= 1 && this.rng() < (tier === 2 ? 0.30 : 0.16)) {
            this.spawnRainSplash(tipX, puddleY, tier === 2 ? 3 : 2, 1.0);
          }
          if (tipY - r.len > h + 8) hit = true;
        }

        if (hit || r.y - r.len > h + 8 || r.x < -34) {
          r.y = -r.len - this.rng() * (h * 0.18);
          r.x = this.rng() * (w + h * 0.24);
        }
      }

      // Update upward splash droplets with gravity.
      for (const sp of this.splashes) {
        if (!sp.active) continue;
        sp.age += dt;
        if (sp.age >= sp.duration) {
          sp.active = false;
          continue;
        }
        sp.vy += 320 * dt;
        sp.x += sp.vx * dt;
        sp.y += sp.vy * dt;
      }

      // Sliding glass condensation droplets leaving realistic curving wet water trails.
      for (const d of this.droplets) {
        d.slideTimer -= dt;
        if (d.sliding) {
          d.y += d.slideSpeed * dt;
          d.x += Math.sin(this.elapsed * 3.6 + d.wobblePhase) * 6.5 * dt;
          d.trailAcc += dt;
          if (d.trailAcc >= 0.055) {
            d.trailAcc = 0;
            if (d.trailCount < DROPLET_TRAIL_LEN) {
              d.trailX[d.trailCount] = d.x;
              d.trailY[d.trailCount] = d.y;
              d.trailCount++;
            } else {
              for (let k = 0; k < DROPLET_TRAIL_LEN - 1; k++) {
                d.trailX[k] = d.trailX[k + 1];
                d.trailY[k] = d.trailY[k + 1];
              }
              d.trailX[DROPLET_TRAIL_LEN - 1] = d.x;
              d.trailY[DROPLET_TRAIL_LEN - 1] = d.y;
            }
          }
          if (d.slideTimer <= 0) {
            d.sliding = false;
            d.slideTimer = 1.8 + this.rng() * 4.2;
          }
          if (d.y > h + 12) {
            d.y = -8;
            d.sliding = false;
            d.slideTimer = 1.4 + this.rng() * 3.4;
            d.trailX[0] = d.x;
            d.trailY[0] = d.y;
            d.trailCount = 1;
          }
        } else if (d.slideTimer <= 0) {
          d.sliding = true;
          d.slideTimer = 0.75 + this.rng() * 1.5;
          d.trailX[0] = d.x;
          d.trailY[0] = d.y;
          d.trailCount = 1;
        }
      }

      this.nextRippleIn -= dt;
      const maxRipples = isPreview ? (tier === 2 ? 9 : 6) : (tier === 0 ? 10 : tier === 1 ? 13 : 16);
      if (this.nextRippleIn <= 0 && this.ripples.length < maxRipples) {
        this.ripples.push({
          x: w * (0.05 + this.rng() * 0.90),
          y: h - (isPreview ? 4 + this.rng() * 14 : 6 + this.rng() * 26),
          age: 0,
          duration: 1.0 + this.rng() * 0.65,
          maxRx: isPreview ? 12 + this.rng() * 10 : 22 + this.rng() * 20,
          alpha: 0.30 + this.rng() * 0.14,
          doubleRing: tier >= 1,
        });
        this.nextRippleIn = isPreview
          ? (tier === 2 ? 0.14 : 0.22) + this.rng() * 0.22
          : (tier === 0 ? 0.26 : tier === 1 ? 0.19 : 0.12) + this.rng() * 0.30;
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
    const t = this.elapsed;

    // Atmospheric night-sky zenith wash.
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

    // Diagonal Milky Way dust clouds on medium/high tiers (pre-baked sprites).
    if (tier >= 1 && bank?.nebulaPrimary && bank?.nebulaSecondary) {
      const nebA = tier === 2 ? 0.115 : 0.065;
      ctx.globalAlpha = nebA;
      ctx.drawImage(bank.nebulaPrimary, w * 0.34, -h * 0.14, w * 0.76, h * 0.62);
      ctx.globalAlpha = nebA * 0.82;
      ctx.drawImage(bank.nebulaSecondary, -w * 0.10, h * 0.30, w * 0.62, h * 0.58);
    }

    // Curated constellations with delicate breathing star-chart lines & anchored bright stars.
    if (this.constellations.length > 0) {
      const lineAlpha = tier === 2 ? 0.14 : 0.085;
      ctx.strokeStyle = palStr.constellationLine;
      ctx.lineWidth = 0.75;
      for (const c of this.constellations) {
        const breathe = 0.72 + 0.28 * Math.sin(t * 0.55 + c.phase);
        ctx.globalAlpha = lineAlpha * breathe;
        ctx.beginPath();
        for (const [aIdx, bIdx] of c.edges) {
          const na = c.nodes[aIdx];
          const nb = c.nodes[bIdx];
          ctx.moveTo(na.x, na.y);
          ctx.lineTo(nb.x, nb.y);
        }
        ctx.stroke();

        // Anchor constellation stars
        for (let ni = 0; ni < c.nodes.length; ni++) {
          const nd = c.nodes[ni];
          const starA = Math.min(0.88, (tier === 2 ? 0.68 : 0.48) * (0.78 + 0.22 * Math.sin(t * 1.1 + c.phase + ni)));
          ctx.globalAlpha = starA;
          if (bank && bank.starCross.length > 0) {
            const spr = bank.starCross[ni % bank.starCross.length];
            const sz = nd.r * 5.8;
            ctx.drawImage(spr, nd.x - sz * 0.5, nd.y - sz * 0.5, sz, sz);
          } else {
            ctx.fillStyle = palStr.stars[0];
            ctx.beginPath();
            ctx.arc(nd.x, nd.y, nd.r, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }
    }

    // Multi-scale twinkling star field.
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
      }
    }

    // Shooting stars (zero per-frame gradient allocations via pre-baked horizontal tail sprite).
    if (this.meteors.length > 0) {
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

        const haloR = m.width * (tier === 2 ? 5.2 : 4.2);
        if (bank?.meteorHeadHalo) {
          ctx.globalAlpha = alpha;
          ctx.drawImage(bank.meteorHeadHalo, m.x - haloR, m.y - haloR, haloR * 2, haloR * 2);
        } else {
          ctx.globalAlpha = alpha * 0.8;
          ctx.fillStyle = palStr.meteorHead;
          ctx.beginPath();
          ctx.arc(m.x, m.y, m.width * 1.4, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }

    // Trailing atmospheric ablation sparks detached behind shooting stars.
    const sparkSprite = bank?.starDot[0] ?? null;
    for (const sp of this.meteorSparks) {
      if (!sp.active) continue;
      const life = 1 - sp.age / sp.duration;
      const a = sp.alpha * life * life;
      if (a <= 0.01) continue;
      ctx.globalAlpha = a;
      if (sparkSprite) {
        const sz = sp.size * 2.4;
        ctx.drawImage(sparkSprite, sp.x - sz * 0.5, sp.y - sz * 0.5, sz, sz);
      } else {
        ctx.fillStyle = palStr.meteorTail;
        ctx.beginPath();
        ctx.arc(sp.x, sp.y, sp.size * 0.55, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  private getSnowDriftGradient(ctx: CanvasRenderingContext2D, pal: ThemePalette, h: number): CanvasGradient {
    if (
      this.cachedSnowDriftGrad &&
      this.cachedSnowDriftCtx === ctx &&
      this.cachedSnowDriftH === h &&
      this.cachedSnowDriftTheme === this.config.theme
    ) {
      return this.cachedSnowDriftGrad;
    }
    const maxBand = this.config.variant === 'preview' ? 28 : 48;
    const grad = ctx.createLinearGradient(0, h - maxBand, 0, h);
    grad.addColorStop(0, rgba(pal.snowDriftTop, 0.44));
    grad.addColorStop(0.42, rgba(pal.snowDriftMid, 0.28));
    grad.addColorStop(1, rgba(pal.snowDriftShadow, 0.14));
    this.cachedSnowDriftGrad = grad;
    this.cachedSnowDriftCtx = ctx;
    this.cachedSnowDriftH = h;
    this.cachedSnowDriftTheme = this.config.theme;
    return grad;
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

    // 0. Subtle winter moonlight atmospheric glow from upper sky (reuses pre-baked zenithWash sprite, zero alloc).
    if (tier >= 1 && bank?.zenithWash) {
      const washR = Math.max(w, h) * 0.68;
      ctx.globalAlpha = tier === 2 ? 0.055 : 0.032;
      ctx.drawImage(bank.zenithWash, w * 0.56 - washR, -h * 0.24 - washR, washR * 2, washR * 2);
    }

    // 1. Falling multi-depth snow flakes (far fine dust -> soft mid flakes -> occasional tiny ice glint -> near bokeh).
    const alphaCap = tier === 2 ? 0.72 : tier === 1 ? 0.64 : 0.52;
    for (const f of this.snow) {
      const atten = focalAttenuation(f.x, f.y, w, h, variant);
      const a = Math.min(alphaCap, f.alpha * mult * atten);
      if (a <= 0.008) continue;

      ctx.globalAlpha = a;
      if (useSprites) {
        if (f.layer === 2 && bank!.snowCrystal.length > 0) {
          const stamp = bank!.snowCrystal[f.colorIdx % bank!.snowCrystal.length];
          const size = f.r * 2.15;
          ctx.save();
          ctx.translate(f.x, f.y);
          ctx.rotate(f.rot);
          ctx.drawImage(stamp, -size * 0.5, -size * 0.5, size, size);
          ctx.restore();
        } else if (f.layer === 3 && bank!.snowBokeh.length > 0) {
          const stamp = bank!.snowBokeh[f.colorIdx % bank!.snowBokeh.length];
          const size = f.r * 3.4;
          ctx.drawImage(stamp, f.x - size * 0.5, f.y - size * 0.5, size, size);
        } else if (f.layer === 1) {
          const stamp = bank!.snowSoft[f.colorIdx % bank!.snowSoft.length];
          const size = f.r * 2.85;
          ctx.drawImage(stamp, f.x - size * 0.5, f.y - size * 0.5, size, size);
        } else {
          const stamp = bank!.snowCrisp[f.colorIdx % bank!.snowCrisp.length];
          const size = f.r * 2.4;
          ctx.drawImage(stamp, f.x - size * 0.5, f.y - size * 0.5, size, size);
        }
      } else {
        ctx.fillStyle = palStr.snow[f.colorIdx % palStr.snow.length];
        ctx.beginPath();
        ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // 2. Freshly landed snowflakes resting & softly melting along UI ledges.
    for (const s of this.settledSnow) {
      if (!s.active) continue;
      const p = clamp(s.age / s.duration, 0, 1);
      const env = p < 0.14 ? p / 0.14 : p > 0.72 ? (1 - p) / 0.28 : 1;
      const a = s.alpha * env;
      if (a <= 0.01) continue;
      ctx.globalAlpha = a;
      if (bank?.snowSettled) {
        const dw = s.r * 2.8;
        const dh = s.r * 1.25;
        ctx.drawImage(bank.snowSettled, s.x - dw * 0.5, s.y - dh * 0.78, dw, dh);
      } else {
        ctx.fillStyle = palStr.snowDriftRim;
        ctx.beginPath();
        ctx.ellipse(s.x, s.y - 1, s.r * 1.1, s.r * 0.45, 0, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // 3. Soft moonlit layered snowdrifts along the bottom sill (subdued night-sky contrast, never harsh white tape).
    if (this.snowDrift.length > 1) {
      const cols = this.snowDrift.length;
      const driftGrad = this.getSnowDriftGradient(ctx, pal, h);

      // Far background snowbank ridge for depth on vivid tier (softer, slightly broader contour).
      if (tier === 2) {
        ctx.beginPath();
        ctx.moveTo(0, h);
        const bgY0 = h - this.snowDrift[0] * 1.32 - 2;
        ctx.lineTo(0, bgY0);
        for (let i = 1; i < cols; i++) {
          const prevX = (i - 1) * SNOW_BUCKET_PX;
          const prevY = h - this.snowDrift[i - 1] * 1.32 - (i < cols * 0.22 ? 1.5 : 4.5);
          const currX = Math.min(w, i * SNOW_BUCKET_PX);
          const currY = h - this.snowDrift[i] * 1.32 - (i < cols * 0.22 ? 1.5 : 4.5);
          ctx.quadraticCurveTo(prevX, prevY, (prevX + currX) * 0.5, (prevY + currY) * 0.5);
        }
        ctx.lineTo(w, h - this.snowDrift[cols - 1] * 1.32 - 4.5);
        ctx.lineTo(w, h);
        ctx.closePath();
        ctx.globalAlpha = 0.36;
        ctx.fillStyle = driftGrad;
        ctx.fill();
      }

      // Foreground live-accumulating snowdrift.
      ctx.beginPath();
      ctx.moveTo(0, h);
      const y0 = h - this.snowDrift[0];
      ctx.lineTo(0, y0);
      for (let i = 1; i < cols; i++) {
        const prevX = (i - 1) * SNOW_BUCKET_PX;
        const prevY = h - this.snowDrift[i - 1];
        const currX = Math.min(w, i * SNOW_BUCKET_PX);
        const currY = h - this.snowDrift[i];
        const midX = (prevX + currX) * 0.5;
        const midY = (prevY + currY) * 0.5;
        ctx.quadraticCurveTo(prevX, prevY, midX, midY);
      }
      const lastY = h - this.snowDrift[cols - 1];
      ctx.lineTo(w, lastY);
      ctx.lineTo(w, h);
      ctx.closePath();

      ctx.globalAlpha = tier === 2 ? 0.72 : 0.48;
      ctx.fillStyle = driftGrad;
      ctx.fill();

      // Delicate moonlit ridge sheen along top crest.
      ctx.beginPath();
      ctx.moveTo(0, y0);
      for (let i = 1; i < cols; i++) {
        const prevX = (i - 1) * SNOW_BUCKET_PX;
        const prevY = h - this.snowDrift[i - 1];
        const currX = Math.min(w, i * SNOW_BUCKET_PX);
        const currY = h - this.snowDrift[i];
        ctx.quadraticCurveTo(prevX, prevY, (prevX + currX) * 0.5, (prevY + currY) * 0.5);
      }
      ctx.lineTo(w, lastY);
      ctx.globalAlpha = tier === 2 ? 0.34 : 0.22;
      ctx.strokeStyle = palStr.snowDriftRim;
      ctx.lineWidth = tier === 2 ? 1.0 : 0.8;
      ctx.stroke();
    }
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

    // High-altitude polar stars.
    const starCap = tier === 2 ? 0.60 : tier === 1 ? 0.48 : 0.36;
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

    // Layered silk aurora curtains + crisp luminous lower emission skirts + vertical magnetic rays.
    const nodesPerRibbon = this.config.variant === 'preview' ? 7 : tier === 2 ? 10 : 8;
    const ribbonCap = tier === 2 ? 0.25 : tier === 1 ? 0.19 : 0.14;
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
          if (ray) {
            const shimmer = 0.52 + 0.48 * Math.sin(t * 0.72 + i * 1.35 + r.phase2);
            const rayW = rx * 0.82;
            const rayH = ry * (tier === 2 ? 2.2 : 1.75);
            ctx.globalAlpha = nodeAlpha * (tier === 2 ? 0.98 : 0.65) * shimmer;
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

    // Bottom frozen-lake aurora reflection shimmer on vivid tier (mirrors live aurora sway at bottom edge).
    if (tier === 2 && bank && bank.auroraPuff.length > 0) {
      const reflY = h - (this.config.variant === 'preview' ? 10 : 18);
      const reflH = this.config.variant === 'preview' ? 14 : 26;
      for (let i = 0; i < 3; i++) {
        const puff = bank.auroraPuff[i % bank.auroraPuff.length];
        const cx = w * (0.22 + i * 0.28 + Math.sin(t * 0.16 + i * 1.9) * 0.08);
        const rw = w * 0.28;
        ctx.globalAlpha = 0.12 + 0.05 * Math.sin(t * 0.5 + i);
        ctx.drawImage(puff, cx - rw * 0.5, reflY - reflH * 0.35, rw, reflH);
      }
      // Crisp horizontal ice-water specular ripple glints
      ctx.strokeStyle = palStr.auroraSkirt;
      ctx.lineWidth = 1;
      for (let k = 0; k < 5; k++) {
        const gx = w * (0.14 + k * 0.18 + Math.sin(t * 0.4 + k * 2.1) * 0.04);
        const gy = h - 4 - (k % 3) * 4.5;
        const gl = 26 + 18 * Math.sin(t * 0.8 + k * 1.7);
        ctx.globalAlpha = 0.14 + 0.08 * Math.sin(t * 1.1 + k);
        ctx.beginPath();
        ctx.moveTo(gx - gl * 0.5, gy);
        ctx.lineTo(gx + gl * 0.5, gy);
        ctx.stroke();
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

    const alphaCap = tier === 2 ? 0.76 : tier === 1 ? 0.68 : 0.60;

    // 1. Delicate warm flight arc trails behind active hero fireflies on vivid tier.
    if (tier === 2) {
      ctx.strokeStyle = palStr.fireflyTrail;
      ctx.lineCap = 'round';
      for (const orb of this.fireflies) {
        if (orb.near || orb.perched || orb.trailCount < 3) continue;
        const wave = 0.5 + 0.5 * Math.sin(t * orb.pulseSpeed + orb.phase);
        const pulse = 0.16 + 0.84 * wave * wave;
        const trailA = Math.min(0.22, 0.20 * pulse * focalAttenuation(orb.x, orb.y, w, h, variant));
        if (trailA <= 0.025) continue;
        ctx.globalAlpha = trailA;
        ctx.lineWidth = Math.max(0.85, orb.r * 0.65);
        ctx.beginPath();
        const oldest = (orb.trailHead - orb.trailCount + 1 + FIREFLY_TRAIL_LEN) % FIREFLY_TRAIL_LEN;
        ctx.moveTo(orb.trailX[oldest], orb.trailY[oldest]);
        for (let k = 1; k < orb.trailCount; k++) {
          const idx = (oldest + k) % FIREFLY_TRAIL_LEN;
          ctx.lineTo(orb.trailX[idx], orb.trailY[idx]);
        }
        ctx.lineTo(orb.x, orb.y);
        ctx.stroke();
      }
    }

    // 2. Fireflies (flying & perched on UI ledges/foliage with warm lantern glow).
    for (const orb of this.fireflies) {
      const wave = 0.5 + 0.5 * Math.sin(t * (orb.perched ? orb.pulseSpeed * 1.45 : orb.pulseSpeed) + orb.phase);
      const pulse = orb.perched ? 0.32 + 0.68 * wave * wave : 0.16 + 0.84 * wave * wave;
      const atten = orb.perched ? 1 : focalAttenuation(orb.x, orb.y, w, h, variant);
      const a = Math.min(alphaCap, (orb.near ? 0.28 : 0.50) * pulse * mult * atten);
      if (a <= 0.01) continue;

      ctx.globalAlpha = a;
      if (useSprites) {
        const stamp = bank!.fireflyGlow[orb.colorIdx % bank!.fireflyGlow.length];
        const size = orb.glowR * (1.85 + 0.44 * wave);
        ctx.drawImage(stamp, orb.x - size * 0.5, orb.y - size * 0.5, size, size);
      } else {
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

    // 1. Wet reflective puddle sheen along the bottom ground plane on medium/high tiers.
    if (tier >= 1) {
      const puddleH = variant === 'preview' ? 18 : tier === 2 ? 34 : 22;
      if (bank?.rainPuddleSheen) {
        ctx.globalAlpha = tier === 2 ? 0.68 : 0.36;
        ctx.drawImage(bank.rainPuddleSheen, 0, h - puddleH, w, puddleH);
      } else {
        ctx.globalAlpha = tier === 2 ? 0.22 : 0.12;
        ctx.fillStyle = palStr.rainPuddle;
        ctx.fillRect(0, h - puddleH, w, puddleH);
      }
    }

    // 2. Three-layer angled rain streaks.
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

    // 3. Upward micro-splashes bouncing off UI card ledges & bottom puddle surface.
    ctx.fillStyle = palStr.rainHighlight;
    for (const sp of this.splashes) {
      if (!sp.active) continue;
      const life = 1 - sp.age / sp.duration;
      const a = sp.alpha * life;
      if (a <= 0.01) continue;
      ctx.globalAlpha = a;
      ctx.beginPath();
      ctx.arc(sp.x, sp.y, sp.size, 0, Math.PI * 2);
      ctx.fill();
    }

    // 4. Marginal glass condensation droplets + realistic curving wet trails when sliding.
    if (this.droplets.length > 0) {
      ctx.lineCap = 'round';
      ctx.strokeStyle = palStr.rainHighlight;
      for (const d of this.droplets) {
        const da = Math.min(0.56, d.alpha * (tier === 2 ? 0.92 : 0.66));
        if (da <= 0.01) continue;
        if (tier === 2 && d.trailCount > 1) {
          ctx.globalAlpha = da * 0.24;
          ctx.lineWidth = Math.max(1.0, d.r * 0.42);
          ctx.beginPath();
          ctx.moveTo(d.trailX[0], d.trailY[0]);
          for (let k = 1; k < d.trailCount; k++) {
            ctx.lineTo(d.trailX[k], d.trailY[k]);
          }
          ctx.lineTo(d.x, d.y);
          ctx.stroke();
        }
        if (bank?.rainDroplet) {
          ctx.globalAlpha = da;
          const dw = d.r * 2.45;
          const dh = d.r * 3.05;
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

    // 5. Perspective elliptical water ripples across the bottom wet surface.
    if (this.ripples.length > 0) {
      ctx.strokeStyle = palStr.rainRipple;
      ctx.lineWidth = 1.05;
      const rippleCap = tier === 2 ? 0.68 : tier === 1 ? 0.54 : 0.42;
      for (const rp of this.ripples) {
        const p = clamp(rp.age / rp.duration, 0, 1);
        const ease = 1 - (1 - p) * (1 - p);
        const rx = 3 + rp.maxRx * ease;
        const ry = rx * 0.26;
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
          const ry2 = rx2 * 0.26;
          ctx.globalAlpha = a * 0.62;
          ctx.beginPath();
          ctx.ellipse(rp.x, rp.y, rx2, ry2, 0, 0, Math.PI * 2);
          ctx.stroke();
        }
      }
    }
    void pal;
  }
}
