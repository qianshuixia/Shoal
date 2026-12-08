import type { BackdropEffect, BackdropIntensity } from './backdrop.ts';
import { intensityMultiplier } from './backdrop.ts';
import type { UiTheme } from './theme.ts';

export type BackdropVariant = 'fullscreen' | 'preview';

export interface BackdropLedge {
  left: number;
  right: number;
  y: number;
}

// Samples stable, non-scrolling horizontal UI ledges (topbar sill and visible workspace pane/inspector roofs)
// strictly outside rAF loops. Scrolling sidebar project cards (.side-list .group) are deliberately excluded:
// a fixed viewport canvas cannot stay lock-stepped to compositor-thread scrolling and would leave ghost snow bands
// across cards or leak above the search header; project cards already carry their own CSS frost/rain rim materials.
export function collectUiLedges(): BackdropLedge[] {
  if (typeof document === 'undefined' || typeof window === 'undefined') return [];
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const out: BackdropLedge[] = [];

  const topbar = document.querySelector<HTMLElement>('.topbar');
  if (topbar) {
    const r = topbar.getBoundingClientRect();
    const left = Math.max(0, r.left);
    const right = Math.min(vw, r.right);
    if (right - left > 40 && r.height > 0 && r.bottom > 8 && r.bottom < vh) {
      out.push({ left, right, y: r.bottom });
    }
  }

  for (const el of document.querySelectorAll<HTMLElement>('.pane, .inspector')) {
    const r = el.getBoundingClientRect();
    const left = Math.max(0, r.left);
    const right = Math.min(vw, r.right);
    if (right - left > 40 && r.height > 40 && r.top > 8 && r.top < vh - 20) {
      out.push({ left, right, y: r.top });
    }
  }

  return out;
}

export interface SnowSoundEvent {
  type: 'gust' | 'clump';
  intensity: number; // 0..1
  xRatio: number; // 0..1 horizontal position for subtle stereo placement
}

export type BackdropSoundEvent =
  | { effect: 'snow'; type: 'gust' | 'clump'; intensity: number; xRatio: number }
  | { effect: 'rain'; type: 'lightning' | 'splash'; intensity: number; xRatio: number }
  | { effect: 'meteors'; type: 'meteor'; intensity: number; xRatio: number }
  | { effect: 'embers'; type: 'crackle'; intensity: number; xRatio: number }
  | { effect: 'abyss'; type: 'bubble'; intensity: number; xRatio: number };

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
  snowWarmLight: Rgb;
  snowWarmFlake: Rgb;
  rainStreak: Rgb;
  rainHighlight: Rgb;
  rainRipple: Rgb;
  rainPuddle: Rgb;
  rainLightning: Rgb;
  emberStages: readonly [Rgb, Rgb, Rgb, Rgb]; // white-gold -> amber -> ember-red -> dying ash
  emberHearth: Rgb;
  abyssCaustics: readonly Rgb[];
  abyssBubble: Rgb;
  abyssDust: Rgb;
  abyssScale: number;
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
    snowWarmLight: [255, 198, 122],
    snowWarmFlake: [255, 238, 208],
    rainStreak: [168, 208, 246],
    rainHighlight: [228, 244, 255],
    rainRipple: [156, 204, 248],
    rainPuddle: [92, 156, 220],
    rainLightning: [204, 228, 255],
    emberStages: [
      [255, 242, 204], // incandescent white-gold
      [255, 166, 68],  // bright hearth amber
      [234, 92, 38],   // deep glowing ember
      [162, 56, 36],   // cooling crimson ash
    ],
    emberHearth: [228, 102, 42],
    abyssCaustics: [
      [78, 178, 212],  // pelagic cyan-blue
      [96, 152, 224],  // deep cobalt shimmer
      [68, 194, 188],  // muted sea-glass teal
    ],
    abyssBubble: [188, 234, 248],
    abyssDust: [156, 206, 228],
    abyssScale: 1.0,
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
    snowWarmLight: [255, 192, 116],
    snowWarmFlake: [255, 234, 202],
    rainStreak: [188, 204, 222],
    rainHighlight: [238, 244, 252],
    rainRipple: [176, 196, 218],
    rainPuddle: [118, 148, 180],
    rainLightning: [218, 230, 246],
    emberStages: [
      [255, 244, 212],
      [246, 162, 66],
      [220, 88, 38],
      [150, 56, 38],
    ],
    emberHearth: [210, 96, 42],
    abyssCaustics: [
      [104, 174, 196], // smoked pelagic teal
      [126, 158, 202], // slate deep blue
      [96, 186, 182],  // muted mist cyan
    ],
    abyssBubble: [204, 226, 238],
    abyssDust: [176, 202, 218],
    abyssScale: 0.90,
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
  snowWarmFlake: string;
  rainStreak: string;
  rainHighlight: string;
  rainRipple: string;
  rainPuddle: string;
  rainLightning: string;
  emberStages: readonly string[];
  abyssBubble: string;
  abyssDust: string;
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
    snowWarmFlake: rgb(PALETTES.midnight.snowWarmFlake),
    rainStreak: rgb(PALETTES.midnight.rainStreak),
    rainHighlight: rgb(PALETTES.midnight.rainHighlight),
    rainRipple: rgb(PALETTES.midnight.rainRipple),
    rainPuddle: rgb(PALETTES.midnight.rainPuddle),
    rainLightning: rgb(PALETTES.midnight.rainLightning),
    emberStages: PALETTES.midnight.emberStages.map(rgb),
    abyssBubble: rgb(PALETTES.midnight.abyssBubble),
    abyssDust: rgb(PALETTES.midnight.abyssDust),
  },
  obsidian: {
    stars: PALETTES.obsidian.stars.map(rgb),
    constellationLine: rgb(PALETTES.obsidian.constellationLine),
    meteorHead: rgb(PALETTES.obsidian.meteorHead),
    meteorTail: rgb(PALETTES.obsidian.meteorTail),
    snow: PALETTES.obsidian.snow.map(rgb),
    snowDriftRim: rgb(PALETTES.obsidian.snowDriftTop),
    snowDriftFill: rgb(PALETTES.obsidian.snowDriftMid),
    snowWarmFlake: rgb(PALETTES.obsidian.snowWarmFlake),
    rainStreak: rgb(PALETTES.obsidian.rainStreak),
    rainHighlight: rgb(PALETTES.obsidian.rainHighlight),
    rainRipple: rgb(PALETTES.obsidian.rainRipple),
    rainPuddle: rgb(PALETTES.obsidian.rainPuddle),
    rainLightning: rgb(PALETTES.obsidian.rainLightning),
    emberStages: PALETTES.obsidian.emberStages.map(rgb),
    abyssBubble: rgb(PALETTES.obsidian.abyssBubble),
    abyssDust: rgb(PALETTES.obsidian.abyssDust),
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

// Quantizes a target FPS down to an integer divisor of the display refresh rate (e.g. 144Hz -> 36/28.8/24/18/12)
// so frame pacing stays evenly spaced without alternating cadence judder.
export function quantizeFpsToRefresh(targetFps: number, displayHz: number): number {
  if (targetFps <= 0) return 0;
  const hz = Number.isFinite(displayHz) && displayHz >= 30 && displayHz <= 360 ? displayHz : 60;
  if (targetFps >= hz) return hz;
  const divisor = Math.max(1, Math.ceil(hz / targetFps - 1e-4));
  return hz / divisor;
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

// --- Scene Particle Interfaces ---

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
  staticBaked?: boolean;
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
  vx: number;
  vy: number;
  // 0: distant fine ice dust, 1: mid-far delicate snowflake crystal, 2: mid-near 3D tumbling crystal, 3: near-camera translucent hero snowflake
  layer: 0 | 1 | 2 | 3;
  r: number;
  terminalVy: number;
  drag: number; // air-drag coupling constant (higher = lighter flake that reacts strongly to wind eddies)
  flutterAmp: number;
  flutterFreq: number;
  phase: number;
  rot: number;
  rotSpeed: number;
  tiltPhase: number;
  tiltSpeed: number;
  alpha: number;
  colorIdx: number;
  shapeIdx: number;
}

interface SnowLedgeCap {
  left: number;
  right: number;
  y: number;
  heights: Float32Array;
  maxH: number;
}

interface SnowClump {
  active: boolean;
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
  alpha: number;
  age: number;
  duration: number;
  shattered: boolean;
}

interface SnowPuff {
  active: boolean;
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
  alpha: number;
  age: number;
  duration: number;
}

interface SnowGustState {
  active: boolean;
  cooldown: number;
  age: number;
  duration: number;
  strength: number; // peak gust boost (px/s)
  dir: number; // +1 or -1
  lift: number; // slight updraft/swirl lift
}

interface SnowMeltRipple {
  active: boolean;
  x: number;
  y: number;
  age: number;
  duration: number;
  maxR: number;
  alpha: number;
}

interface SnowPointerState {
  active: boolean;
  x: number;
  y: number;
  vx: number;
  vy: number;
  dwell: number;
  lastUpdated: number;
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

interface GlassSnowFlake {
  x: number;
  y: number;
  r: number;
  rot: number;
  age: number;
  duration: number;
  meltStart: number; // normalized [0..1] when crystal starts melting into moisture bead
  slipSpeed: number;
  alpha: number;
  colorIdx: number;
}

interface RainStreak {
  x: number;
  y: number;
  layer: 0 | 1 | 2; // 0 distant fine, 1 mid crisp, 2 near hero streak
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

interface GlassBead {
  x: number;
  y: number;
  r: number;
  maxR: number;
  growthRate: number;
  alpha: number;
  age: number;
}

interface TrailBead {
  active: boolean;
  x: number;
  y: number;
  r: number;
  age: number;
  duration: number;
  alpha: number;
}

interface GlassDroplet {
  x: number;
  y: number;
  vx: number;
  vy: number;
  mass: number;
  critMass: number;
  stopMass: number;
  growthRate: number;
  r: number;
  alpha: number;
  sliding: boolean;
  holdTimer: number;
  wobblePhase: number;
  trailX: Float32Array;
  trailY: Float32Array;
  trailCount: number;
  trailDistAcc: number;
  beadDistAcc: number;
  nextBeadDist: number;
  trailFade: number; // fades residual track gently when clinging
}

interface LightningState {
  active: boolean;
  cooldown: number;
  age: number;
  duration: number;
  xRatio: number;
  peak: number;
  dual: boolean;
  hasBolt: boolean;
  boltX: Float32Array;
  boltY: Float32Array;
  boltCount: number;
}

interface EmberParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  temp: number; // 1.0 incandescent -> 0.0 extinguished
  coolingRate: number;
  buoyancy: number;
  drag: number;
  size: number;
  layer: 0 | 1 | 2; // 0 distant fine ash, 1 crisp hot spark, 2 near soft warm bokeh
  flickerPhase: number;
  flickerFreq: number;
  alpha: number;
}

interface AbyssCaustic {
  xRatio: number;
  widthRatio: number;
  heightRatio: number;
  angle: number;
  swayAmp: number;
  swaySpeed: number;
  pulseSpeed: number;
  phase: number;
  alpha: number;
  colorIdx: number;
}

interface MarineDust {
  x: number;
  y: number;
  r: number;
  vx: number;
  swellAmp: number;
  swellFreq: number;
  phase: number;
  alpha: number;
}

interface AbyssBubble {
  x: number;
  y: number;
  r: number;
  vy: number;
  wobbleAmp: number;
  wobbleFreq: number;
  phase: number;
  alpha: number;
}

interface SpriteBank {
  theme: UiTheme;
  builtEffects: Set<BackdropEffect>;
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
  snowNearCrystal: HTMLCanvasElement[];
  snowWarmCrystal: HTMLCanvasElement[];
  snowWarmNearCrystal: HTMLCanvasElement[];
  snowWarmLampGlow: HTMLCanvasElement | null;
  snowMeltHalo: HTMLCanvasElement | null;
  snowSettled: HTMLCanvasElement | null;
  rainFar: HTMLCanvasElement | null;
  rainNear: HTMLCanvasElement | null;
  rainHero: HTMLCanvasElement | null;
  rainDroplet: HTMLCanvasElement | null;
  rainMicroBead: HTMLCanvasElement | null;
  rainPuddleSheen: HTMLCanvasElement | null;
  rainLightningGlow: HTMLCanvasElement | null;
  emberGlow: HTMLCanvasElement[]; // 4 thermal stages
  emberStreak: HTMLCanvasElement | null;
  emberHearthGlow: HTMLCanvasElement | null;
  abyssRay: HTMLCanvasElement[];
  abyssGlow: HTMLCanvasElement[];
  abyssBubble: HTMLCanvasElement | null;
  abyssDust: HTMLCanvasElement | null;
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

// Pre-baked 6-fold crystalline snowflake sprite (5 distinct hexagonal archetypes at 64x64, or airy 72x72 near hero).
// Uses a two-pass silhouette glow + crisp ice skeleton with only a tiny central gleam so snowflakes always read as delicate crystals, never fuzzy blobs.
function makeSnowCrystalSprite(col: Rgb, variant = 0, nearHero = false): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  const size = nearHero ? 72 : 64;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  const half = size * 0.5;
  const arm = half - (nearHero ? 6.5 : 5.5);

  const coreHalo = ctx.createRadialGradient(half, half, 0, half, half, arm * (nearHero ? 0.44 : 0.34));
  coreHalo.addColorStop(0, rgba(col, nearHero ? 0.28 : 0.22));
  coreHalo.addColorStop(0.55, rgba(col, nearHero ? 0.08 : 0.05));
  coreHalo.addColorStop(1, rgba(col, 0));
  ctx.fillStyle = coreHalo;
  ctx.fillRect(0, 0, size, size);

  const v = ((variant % 5) + 5) % 5;

  const drawGeometry = (strokeAlpha: number, widthScale: number, fillAlpha: number) => {
    ctx.save();
    ctx.translate(half, half);
    ctx.strokeStyle = rgba(col, strokeAlpha);
    ctx.fillStyle = rgba(col, fillAlpha);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    if (v === 2) {
      // Variant 2: Sectored hexagonal ice plate with radiating crystalline tips
      const plateR = arm * 0.44;
      ctx.lineWidth = 1.85 * widthScale;
      ctx.beginPath();
      for (let i = 0; i < 6; i++) {
        const a = (i * Math.PI) / 3 - Math.PI / 2;
        const px = Math.cos(a) * plateR;
        const py = Math.sin(a) * plateR;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      ctx.lineWidth = 1.25 * widthScale;
      ctx.beginPath();
      for (let i = 0; i < 6; i++) {
        const a = (i * Math.PI) / 3 - Math.PI / 2;
        const px = Math.cos(a) * (plateR * 0.54);
        const py = Math.sin(a) * (plateR * 0.54);
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.stroke();

      for (let i = 0; i < 6; i++) {
        ctx.save();
        ctx.rotate((i * Math.PI) / 3);
        ctx.lineWidth = 1.95 * widthScale;
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(0, -arm * 0.96);
        const y1 = -arm * 0.64;
        const l1 = arm * 0.24;
        ctx.moveTo(0, y1);
        ctx.lineTo(-l1 * 0.866, y1 - l1 * 0.5);
        ctx.moveTo(0, y1);
        ctx.lineTo(l1 * 0.866, y1 - l1 * 0.5);
        ctx.stroke();
        ctx.restore();
      }
    } else if (v === 1) {
      // Variant 1: Fernlike hero stellar dendrite (3-tier 60° branches + micro-twigs)
      for (let i = 0; i < 6; i++) {
        ctx.save();
        ctx.rotate((i * Math.PI) / 3);
        ctx.lineWidth = 2.15 * widthScale;
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(0, -arm);
        ctx.stroke();

        ctx.lineWidth = 1.6 * widthScale;
        ctx.beginPath();
        const y1 = -arm * 0.34;
        const l1 = arm * 0.38;
        ctx.moveTo(0, y1);
        ctx.lineTo(-l1 * 0.866, y1 - l1 * 0.5);
        ctx.moveTo(0, y1);
        ctx.lineTo(l1 * 0.866, y1 - l1 * 0.5);
        const sx1 = l1 * 0.46 * 0.866;
        const sy1 = y1 - l1 * 0.46 * 0.5;
        const tl = arm * 0.13;
        ctx.moveTo(-sx1, sy1);
        ctx.lineTo(-sx1, sy1 - tl);
        ctx.moveTo(sx1, sy1);
        ctx.lineTo(sx1, sy1 - tl);

        const y2 = -arm * 0.60;
        const l2 = arm * 0.30;
        ctx.moveTo(0, y2);
        ctx.lineTo(-l2 * 0.866, y2 - l2 * 0.5);
        ctx.moveTo(0, y2);
        ctx.lineTo(l2 * 0.866, y2 - l2 * 0.5);

        const y3 = -arm * 0.80;
        const l3 = arm * 0.17;
        ctx.moveTo(0, y3);
        ctx.lineTo(-l3 * 0.866, y3 - l3 * 0.5);
        ctx.moveTo(0, y3);
        ctx.lineTo(l3 * 0.866, y3 - l3 * 0.5);
        ctx.stroke();
        ctx.restore();
      }
      ctx.lineWidth = 1.45 * widthScale;
      ctx.beginPath();
      for (let i = 0; i < 6; i++) {
        const a = (i * Math.PI) / 3 - Math.PI / 2;
        const px = Math.cos(a) * (arm * 0.19);
        const py = Math.sin(a) * (arm * 0.19);
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    } else if (v === 3) {
      // Variant 3: Broad-branch crystal star with diamond spear petals & inner hex web
      ctx.lineWidth = 1.45 * widthScale;
      ctx.beginPath();
      for (let i = 0; i < 6; i++) {
        const a = (i * Math.PI) / 3 - Math.PI / 2;
        const px = Math.cos(a) * (arm * 0.28);
        const py = Math.sin(a) * (arm * 0.28);
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.stroke();

      for (let i = 0; i < 6; i++) {
        ctx.save();
        ctx.rotate((i * Math.PI) / 3);
        ctx.lineWidth = 2.05 * widthScale;
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(0, -arm * 0.66);
        const y1 = -arm * 0.44;
        const l1 = arm * 0.28;
        ctx.moveTo(0, y1);
        ctx.lineTo(-l1 * 0.866, y1 - l1 * 0.5);
        ctx.moveTo(0, y1);
        ctx.lineTo(l1 * 0.866, y1 - l1 * 0.5);
        ctx.stroke();

        ctx.lineWidth = 1.55 * widthScale;
        ctx.beginPath();
        ctx.moveTo(0, -arm * 0.60);
        ctx.lineTo(arm * 0.13, -arm * 0.78);
        ctx.lineTo(0, -arm * 0.98);
        ctx.lineTo(-arm * 0.13, -arm * 0.78);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      }
    } else if (v === 4) {
      // Variant 4: Airy frost needle star (crisp minimalist 6-pointer, ultra legible at smaller scales)
      for (let i = 0; i < 6; i++) {
        ctx.save();
        ctx.rotate((i * Math.PI) / 3);
        ctx.lineWidth = 2.2 * widthScale;
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(0, -arm * 0.96);
        ctx.stroke();

        ctx.lineWidth = 1.7 * widthScale;
        ctx.beginPath();
        const y1 = -arm * 0.56;
        const l1 = arm * 0.30;
        ctx.moveTo(0, y1);
        ctx.lineTo(-l1 * 0.866, y1 - l1 * 0.5);
        ctx.moveTo(0, y1);
        ctx.lineTo(l1 * 0.866, y1 - l1 * 0.5);
        const y0 = -arm * 0.30;
        const l0 = arm * 0.15;
        ctx.moveTo(0, y0);
        ctx.lineTo(-l0 * 0.866, y0 - l0 * 0.5);
        ctx.moveTo(0, y0);
        ctx.lineTo(l0 * 0.866, y0 - l0 * 0.5);
        ctx.stroke();
        ctx.restore();
      }
    } else {
      // Variant 0: Classic balanced 6-arm stellar dendrite
      for (let i = 0; i < 6; i++) {
        ctx.save();
        ctx.rotate((i * Math.PI) / 3);
        ctx.lineWidth = 2.25 * widthScale;
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(0, -arm * 0.98);
        ctx.stroke();

        ctx.lineWidth = 1.75 * widthScale;
        ctx.beginPath();
        const y1 = -arm * 0.42;
        const l1 = arm * 0.36;
        ctx.moveTo(0, y1);
        ctx.lineTo(-l1 * 0.866, y1 - l1 * 0.5);
        ctx.moveTo(0, y1);
        ctx.lineTo(l1 * 0.866, y1 - l1 * 0.5);

        const y2 = -arm * 0.70;
        const l2 = arm * 0.24;
        ctx.moveTo(0, y2);
        ctx.lineTo(-l2 * 0.866, y2 - l2 * 0.5);
        ctx.moveTo(0, y2);
        ctx.lineTo(l2 * 0.866, y2 - l2 * 0.5);
        ctx.stroke();
        ctx.restore();
      }
    }

    ctx.fillStyle = rgba(col, Math.min(1, strokeAlpha * 0.95));
    ctx.beginPath();
    ctx.arc(0, 0, (nearHero ? 2.3 : 2.0) * widthScale, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  };

  // Soft silhouette-hugging ice glow + razor-sharp crystal core
  drawGeometry(nearHero ? 0.22 : 0.16, nearHero ? 2.0 : 1.7, nearHero ? 0.10 : 0.08);
  drawGeometry(nearHero ? 0.88 : 0.96, nearHero ? 0.95 : 1.0, nearHero ? 0.20 : 0.26);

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

function makeRainStreakSprite(streakCol: Rgb, tipCol: Rgb, widthPx: number, w = 24, h = 72): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  const x1 = w - 4;
  const y1 = 2;
  const len = h - 4;
  const x2 = x1 + len * -0.16;
  const y2 = y1 + len;
  const grad = ctx.createLinearGradient(x1, y1, x2, y2);
  grad.addColorStop(0, rgba(streakCol, 0));
  grad.addColorStop(0.32, rgba(streakCol, 0.22));
  grad.addColorStop(0.76, rgba(streakCol, 0.76));
  grad.addColorStop(0.95, rgba(tipCol, 0.96));
  grad.addColorStop(1, rgba(tipCol, 0.85));
  ctx.strokeStyle = grad;
  ctx.lineWidth = widthPx;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
  return c;
}

// Pre-baked glass raindrop with gravity-weighted pear silhouette, subtle dark upper rim,
// bright lower refractive meniscus arc, and crisp top-left specular pinpoint.
function makeRainDropletSprite(col: Rgb, hi: Rgb): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  const w = 28;
  const h = 38;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  const cx = w * 0.5;
  const topY = 5.5;
  const botY = 32.5;
  const bulbY = 23.5;
  const rx = 7.2;

  const tracePear = () => {
    ctx.beginPath();
    ctx.moveTo(cx, topY);
    ctx.bezierCurveTo(cx + rx * 0.58, topY + 6.5, cx + rx * 1.14, bulbY - 4.5, cx + rx, bulbY + 1.5);
    ctx.bezierCurveTo(cx + rx * 0.92, botY - 1.2, cx + rx * 0.42, botY, cx, botY);
    ctx.bezierCurveTo(cx - rx * 0.42, botY, cx - rx * 0.92, botY - 1.2, cx - rx, bulbY + 1.5);
    ctx.bezierCurveTo(cx - rx * 1.14, bulbY - 4.5, cx - rx * 0.58, topY + 6.5, cx, topY);
    ctx.closePath();
  };

  // Subtle dark contact halo beneath bulb so drop reads crisply on dark glass
  ctx.save();
  ctx.fillStyle = 'rgba(4, 9, 18, 0.42)';
  ctx.beginPath();
  ctx.ellipse(cx, botY + 0.8, rx * 0.86, 2.8, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  // Translucent glass body with internal refraction gradient (darker top, luminous bottom lens)
  tracePear();
  const body = ctx.createLinearGradient(cx, topY, cx, botY);
  body.addColorStop(0, rgba(col, 0.14));
  body.addColorStop(0.48, rgba(col, 0.24));
  body.addColorStop(0.82, rgba(hi, 0.54));
  body.addColorStop(1, rgba(hi, 0.78));
  ctx.fillStyle = body;
  ctx.fill();

  // Subtle outer meniscus edge
  tracePear();
  ctx.strokeStyle = rgba(hi, 0.42);
  ctx.lineWidth = 0.85;
  ctx.stroke();

  // Bright lower internal caustic crescent (signature water-on-glass refraction)
  ctx.strokeStyle = rgba(hi, 0.95);
  ctx.lineWidth = 1.55;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.arc(cx, bulbY + 1.4, rx * 0.68, Math.PI * 0.16, Math.PI * 0.84);
  ctx.stroke();

  // Crisp top-left specular pinpoint
  ctx.fillStyle = 'rgba(255,255,255,0.96)';
  ctx.beginPath();
  ctx.ellipse(cx - 2.3, bulbY - 3.6, 1.35, 1.95, -0.25, 0, Math.PI * 2);
  ctx.fill();

  return c;
}

// Tiny clinging condensation/trail micro-bead on glass (delicate translucent dot with lower glint).
function makeRainMicroBeadSprite(col: Rgb, hi: Rgb): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  const w = 14;
  const h = 16;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  const cx = w * 0.5;
  const cy = h * 0.54;
  const g = ctx.createRadialGradient(cx, cy + 1.2, 0.4, cx, cy, 5.4);
  g.addColorStop(0, rgba(col, 0.22));
  g.addColorStop(0.58, rgba(col, 0.34));
  g.addColorStop(0.84, rgba(hi, 0.72));
  g.addColorStop(1, rgba(hi, 0));
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.ellipse(cx, cy, 4.4, 5.2, 0, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = 'rgba(255,255,255,0.88)';
  ctx.beginPath();
  ctx.arc(cx - 1.2, cy - 1.5, 0.95, 0, Math.PI * 2);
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
  g.addColorStop(0.40, rgba(col, 0.10));
  g.addColorStop(0.78, rgba(col, 0.26));
  g.addColorStop(1, rgba(hi, 0.38));
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);

  ctx.fillStyle = rgba(hi, 0.22);
  ctx.fillRect(24, h * 0.62, 54, 1.1);
  ctx.fillRect(118, h * 0.74, 72, 1.1);
  ctx.fillRect(198, h * 0.58, 38, 1);
  return c;
}

// Pre-baked velocity-aligned ember streak sprite (tail at x=0 -> hot head at x=w).
function makeEmberStreakSprite(coreCol: Rgb, hotCol: Rgb, warmCol: Rgb): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  const w = 44;
  const h = 10;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  const midY = h * 0.5;
  const grad = ctx.createLinearGradient(w - 3, midY, 2, midY);
  grad.addColorStop(0, rgba(coreCol, 1));
  grad.addColorStop(0.28, rgba(hotCol, 0.85));
  grad.addColorStop(0.68, rgba(warmCol, 0.32));
  grad.addColorStop(1, rgba(warmCol, 0));
  ctx.strokeStyle = grad;
  ctx.lineWidth = 2.6;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(w - 3, midY);
  ctx.lineTo(2, midY);
  ctx.stroke();
  return c;
}

// Pre-baked soft underwater refractive caustic light shaft descending from surface.
function makeAbyssRaySprite(col: Rgb): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  const w = 64;
  const h = 180;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');
  if (!ctx) return null;

  const vGrad = ctx.createLinearGradient(0, 0, 0, h);
  vGrad.addColorStop(0, rgba(col, 0.86));
  vGrad.addColorStop(0.18, rgba(col, 0.56));
  vGrad.addColorStop(0.55, rgba(col, 0.22));
  vGrad.addColorStop(0.84, rgba(col, 0.05));
  vGrad.addColorStop(1, rgba(col, 0));
  ctx.fillStyle = vGrad;
  ctx.fillRect(0, 0, w, h);

  ctx.globalCompositeOperation = 'destination-in';
  const hGrad = ctx.createLinearGradient(0, 0, w, 0);
  hGrad.addColorStop(0, 'rgba(0,0,0,0)');
  hGrad.addColorStop(0.24, 'rgba(0,0,0,0.48)');
  hGrad.addColorStop(0.5, 'rgba(0,0,0,1)');
  hGrad.addColorStop(0.76, 'rgba(0,0,0,0.48)');
  hGrad.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = hGrad;
  ctx.fillRect(0, 0, w, h);
  return c;
}

// Pre-baked hollow translucent underwater micro-bubble (thin luminous rim, clear interior).
function makeAbyssBubbleSprite(col: Rgb): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  const size = 24;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  const half = size * 0.5;
  const r = half - 3;

  const rim = ctx.createRadialGradient(half, half, r * 0.55, half, half, r + 1.5);
  rim.addColorStop(0, rgba(col, 0.02));
  rim.addColorStop(0.68, rgba(col, 0.14));
  rim.addColorStop(0.88, rgba(col, 0.62));
  rim.addColorStop(1, rgba(col, 0));
  ctx.fillStyle = rim;
  ctx.beginPath();
  ctx.arc(half, half, r + 1.5, 0, Math.PI * 2);
  ctx.fill();

  ctx.strokeStyle = rgba(col, 0.72);
  ctx.lineWidth = 1.05;
  ctx.beginPath();
  ctx.arc(half, half, r * 0.92, 0, Math.PI * 2);
  ctx.stroke();

  // Crisp top-left specular crescent
  ctx.strokeStyle = 'rgba(255,255,255,0.88)';
  ctx.lineWidth = 1.25;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.arc(half, half, r * 0.64, Math.PI * 1.08, Math.PI * 1.48);
  ctx.stroke();
  return c;
}

function createEmptySpriteBank(theme: UiTheme): SpriteBank {
  return {
    theme,
    builtEffects: new Set<BackdropEffect>(),
    zenithWash: null,
    nebulaPrimary: null,
    nebulaSecondary: null,
    starDot: [],
    starCross: [],
    meteorTail: null,
    meteorHeadHalo: null,
    snowCrisp: [],
    snowSoft: [],
    snowCrystal: [],
    snowNearCrystal: [],
    snowWarmCrystal: [],
    snowWarmNearCrystal: [],
    snowWarmLampGlow: null,
    snowMeltHalo: null,
    snowSettled: null,
    rainFar: null,
    rainNear: null,
    rainHero: null,
    rainDroplet: null,
    rainMicroBead: null,
    rainPuddleSheen: null,
    rainLightningGlow: null,
    emberGlow: [],
    emberStreak: null,
    emberHearthGlow: null,
    abyssRay: [],
    abyssGlow: [],
    abyssBubble: null,
    abyssDust: null,
  };
}

function populateSpritesForEffect(bank: SpriteBank, effect: BackdropEffect): void {
  if (typeof document === 'undefined' || effect === 'none' || bank.builtEffects.has(effect)) return;
  const pal = PALETTES[bank.theme];

  const ensureZenith = () => {
    if (!bank.zenithWash) {
      bank.zenithWash = makeRadialSprite(96, [
        [0, rgba(pal.zenithGlow, 1)],
        [0.52, rgba(pal.zenithGlow, 0.38)],
        [1, rgba(pal.zenithGlow, 0)],
      ]);
    }
  };
  const ensureStars = () => {
    if (bank.starDot.length === 0) {
      for (const col of pal.stars) {
        const dot = makeRadialSprite(14, [
          [0, rgba(col, 1)],
          [0.48, rgba(col, 0.84)],
          [0.82, rgba(col, 0.18)],
          [1, rgba(col, 0)],
        ]);
        if (dot) bank.starDot.push(dot);
        const cross = makeStarCrossSprite(col);
        if (cross) bank.starCross.push(cross);
      }
    }
  };

  if (effect === 'meteors') {
    ensureZenith();
    ensureStars();
    if (!bank.nebulaPrimary) {
      bank.nebulaPrimary = makeRadialSprite(128, [
        [0, rgba(pal.nebulaPrimary, 0.85)],
        [0.42, rgba(pal.nebulaPrimary, 0.34)],
        [0.78, rgba(pal.nebulaPrimary, 0.08)],
        [1, rgba(pal.nebulaPrimary, 0)],
      ]);
    }
    if (!bank.nebulaSecondary) {
      bank.nebulaSecondary = makeRadialSprite(128, [
        [0, rgba(pal.nebulaSecondary, 0.82)],
        [0.45, rgba(pal.nebulaSecondary, 0.30)],
        [0.8, rgba(pal.nebulaSecondary, 0.06)],
        [1, rgba(pal.nebulaSecondary, 0)],
      ]);
    }
    if (!bank.meteorTail) bank.meteorTail = makeMeteorTailSprite(pal.meteorHead, pal.meteorTail);
    if (!bank.meteorHeadHalo) {
      bank.meteorHeadHalo = makeRadialSprite(36, [
        [0, rgba(pal.meteorHead, 0.96)],
        [0.36, rgba(pal.meteorTail, 0.38)],
        [0.72, rgba(pal.meteorTail, 0.09)],
        [1, rgba(pal.meteorTail, 0)],
      ]);
    }
  } else if (effect === 'snow') {
    ensureZenith();
    if (bank.snowCrystal.length === 0) {
      for (let ci = 0; ci < pal.snow.length; ci++) {
        const col = pal.snow[ci];
        const crisp = makeRadialSprite(12, [
          [0, rgba(col, 1)],
          [0.52, rgba(col, 0.84)],
          [1, rgba(col, 0)],
        ]);
        if (crisp) bank.snowCrisp.push(crisp);
        const s = makeRadialSprite(22, [
          [0, rgba(col, 0.86)],
          [0.38, rgba(col, 0.48)],
          [0.74, rgba(col, 0.14)],
          [1, rgba(col, 0)],
        ]);
        if (s) bank.snowSoft.push(s);
      }
      // 5 distinct high-resolution 6-fold crystal snowflake shapes
      for (let vi = 0; vi < 5; vi++) {
        const cry = makeSnowCrystalSprite(pal.snow[vi % pal.snow.length], vi, false);
        if (cry) bank.snowCrystal.push(cry);
      }
      // 3 airy foreground hero snowflake crystals (no round bokeh orbs)
      const nearVariants = [1, 0, 3];
      for (let ni = 0; ni < nearVariants.length; ni++) {
        const nearCry = makeSnowCrystalSprite(pal.snow[ni % pal.snow.length], nearVariants[ni], true);
        if (nearCry) bank.snowNearCrystal.push(nearCry);
      }
      // Warm streetlamp-kissed snowflake crystals using identical variant index order as cold sprites so flakes never morph shapes when crossing the lamp margin
      for (let wi = 0; wi < 5; wi++) {
        const warmCry = makeSnowCrystalSprite(pal.snowWarmFlake, wi, false);
        if (warmCry) bank.snowWarmCrystal.push(warmCry);
      }
      for (const wv of nearVariants) {
        const warmNear = makeSnowCrystalSprite(pal.snowWarmFlake, wv, true);
        if (warmNear) bank.snowWarmNearCrystal.push(warmNear);
      }
      bank.snowWarmLampGlow = makeRadialSprite(128, [
        [0, rgba(pal.snowWarmLight, 0.68)],
        [0.32, rgba(pal.snowWarmLight, 0.28)],
        [0.68, rgba(pal.snowWarmLight, 0.06)],
        [1, rgba(pal.snowWarmLight, 0)],
      ]);
      bank.snowMeltHalo = makeRadialSprite(44, [
        [0, rgba(pal.snow[0], 0.34)],
        [0.42, rgba(pal.snow[1], 0.16)],
        [0.74, rgba(pal.snow[0], 0.24)],
        [0.90, rgba(pal.snow[1], 0.06)],
        [1, rgba(pal.snow[1], 0)],
      ]);
      bank.snowSettled = makeSettledSnowSprite(pal.snowDriftTop, pal.snowDriftMid);
    }
    if (!bank.rainMicroBead) {
      bank.rainMicroBead = makeRainMicroBeadSprite(pal.snow[1], pal.snow[2]);
    }
  } else if (effect === 'rain') {
    if (!bank.rainFar) {
      bank.rainFar = makeRainStreakSprite(pal.rainStreak, pal.rainStreak, 1.05, 22, 68);
      bank.rainNear = makeRainStreakSprite(pal.rainStreak, pal.rainHighlight, 1.5, 26, 86);
      bank.rainHero = makeRainStreakSprite(pal.rainHighlight, [244, 250, 255], 1.95, 32, 114);
      bank.rainDroplet = makeRainDropletSprite(pal.rainStreak, pal.rainHighlight);
      bank.rainMicroBead = makeRainMicroBeadSprite(pal.rainStreak, pal.rainHighlight);
      bank.rainPuddleSheen = makeRainPuddleSprite(pal.rainPuddle, pal.rainHighlight);
      bank.rainLightningGlow = makeRadialSprite(128, [
        [0, rgba(pal.rainLightning, 0.96)],
        [0.26, rgba(pal.rainLightning, 0.54)],
        [0.62, rgba(pal.rainStreak, 0.16)],
        [1, rgba(pal.rainStreak, 0)],
      ]);
    }
  } else if (effect === 'embers') {
    if (bank.emberGlow.length === 0) {
      for (let i = 0; i < pal.emberStages.length; i++) {
        const col = pal.emberStages[i];
        const inner = i === 0 ? 'rgba(255,253,242,1)' : rgba(col, 0.96);
        const s = makeRadialSprite(48, [
          [0, inner],
          [0.18, rgba(col, 0.92)],
          [0.44, rgba(col, 0.36)],
          [0.76, rgba(col, 0.08)],
          [1, rgba(col, 0)],
        ]);
        if (s) bank.emberGlow.push(s);
      }
      bank.emberStreak = makeEmberStreakSprite(pal.emberStages[0], pal.emberStages[1], pal.emberStages[2]);
      bank.emberHearthGlow = makeRadialSprite(128, [
        [0, rgba(pal.emberHearth, 0.72)],
        [0.42, rgba(pal.emberHearth, 0.28)],
        [0.78, rgba(pal.emberHearth, 0.06)],
        [1, rgba(pal.emberHearth, 0)],
      ]);
    }
  } else if (effect === 'abyss') {
    if (bank.abyssRay.length === 0) {
      for (const col of pal.abyssCaustics) {
        const ray = makeAbyssRaySprite(col);
        if (ray) bank.abyssRay.push(ray);
        const glow = makeRadialSprite(96, [
          [0, rgba(col, 0.72)],
          [0.45, rgba(col, 0.26)],
          [0.82, rgba(col, 0.05)],
          [1, rgba(col, 0)],
        ]);
        if (glow) bank.abyssGlow.push(glow);
      }
      bank.abyssBubble = makeAbyssBubbleSprite(pal.abyssBubble);
      bank.abyssDust = makeRadialSprite(14, [
        [0, rgba(pal.abyssDust, 0.95)],
        [0.52, rgba(pal.abyssDust, 0.45)],
        [1, rgba(pal.abyssDust, 0)],
      ]);
    }
  }
  bank.builtEffects.add(effect);
}

const SNOW_BUCKET_PX = 14;
const LEDGE_SNOW_BUCKET_PX = 12;
const MAX_SETTLED_SNOW = 38;
const MAX_SNOW_CLUMPS = 6;
const MAX_SNOW_PUFFS = 42;
const MAX_SNOW_MELT_RIPPLES = 4;
const MAX_RAIN_SPLASHES = 48;
const MAX_METEOR_SPARKS = 28;
const MAX_TRAIL_BEADS = 160;
const DROPLET_TRAIL_LEN = 26;
const MAX_LIGHTNING_BOLT_PTS = 8;

// Evaluates realistic double-flicker atmospheric lightning intensity [0..1].
function evalLightningEnvelope(p: number, dual: boolean): number {
  if (p <= 0 || p >= 1) return 0;
  if (p < 0.07) {
    return p / 0.07;
  }
  if (p < 0.22) {
    const u = (p - 0.07) / 0.15;
    return 1 - 0.82 * u * u;
  }
  if (dual && p < 0.34) {
    const u = (p - 0.22) / 0.12;
    return 0.18 + 0.46 * Math.sin(u * Math.PI * 0.5);
  }
  const tailStart = dual ? 0.34 : 0.22;
  const tailPeak = dual ? 0.64 : 0.24;
  const u = clamp((p - tailStart) / (1 - tailStart), 0, 1);
  const decay = 1 - u;
  return tailPeak * decay * decay * decay;
}

export class BackdropEngine {
  private width = 0;
  private height = 0;
  private elapsed = 0;
  private config: BackdropRenderConfig;
  private rng = mulberry32(0x5a7f319d);
  private sprites: SpriteBank | null = null;

  // Cached UI horizontal ledges (topbar edge, pane tops, visible project card roofs) for physical landing/splash.
  private ledges: BackdropLedge[] = [];

  // Meteors state
  private stars: StarParticle[] = [];
  private constellations: Constellation[] = [];
  private meteors: MeteorBolt[] = [];
  private meteorSparks: MeteorSpark[] = [];
  private nextMeteorIn = 0.6;

  // Snow state + live ground snowdrift heightmap + ledge-settled snow + ledge snow caps + clump shedding + glass snow + pointer wake
  private snow: SnowFlake[] = [];
  private snowDrift: Float32Array = new Float32Array(0);
  private snowDriftCap: Float32Array = new Float32Array(0);
  private snowLedgeCaps: SnowLedgeCap[] = [];
  private snowClumps: SnowClump[] = [];
  private snowPuffs: SnowPuff[] = [];
  private snowMeltRipples: SnowMeltRipple[] = [];
  private snowGust: SnowGustState = {
    active: false,
    cooldown: 11,
    age: 0,
    duration: 3.8,
    strength: 0,
    dir: 1,
    lift: 0,
  };
  private snowPointer: SnowPointerState = {
    active: false,
    x: 0,
    y: 0,
    vx: 0,
    vy: 0,
    dwell: 0,
    lastUpdated: -10,
  };
  private snowEventListener: ((ev: SnowSoundEvent) => void) | null = null;
  private soundEventListener: ((ev: BackdropSoundEvent) => void) | null = null;
  private nextRainSplashAudioAt = 0;
  private nextEmberAudioAt = 0;
  private nextAbyssAudioAt = 0;
  private nextClumpCooldown = 7.5;
  private settledSnow: SettledSnowFlake[] = [];
  private glassSnow: GlassSnowFlake[] = [];
  private cachedSnowDriftGrad: CanvasGradient | null = null;
  private cachedSnowDriftCtx: CanvasRenderingContext2D | null = null;
  private cachedSnowDriftH = 0;
  private cachedSnowDriftTheme: UiTheme | null = null;
  private snowDriftCanvas: HTMLCanvasElement | null = null;
  private snowDriftDirty = true;
  private snowDriftLastBake = -1;
  private snowDriftBandH = 0;
  private snowDriftCacheKey = '';

  // Offscreen static backdrop cache (zenith glow, nebulae, dim static starfield) rebuilt only on resize/theme/config change.
  private staticSkyCanvas: HTMLCanvasElement | null = null;
  private staticSkyKey = '';

  // Rain state: slanted streaks + ledge/puddle splashes + glass micro-beads + stick-slip runners + trail beads + lightning
  private rain: RainStreak[] = [];
  private ripples: RainRipple[] = [];
  private splashes: RainSplash[] = [];
  private glassBeads: GlassBead[] = [];
  private droplets: GlassDroplet[] = [];
  private trailBeads: TrailBead[] = [];
  private nextTrailBeadIdx = 0;
  private nextRippleIn = 0.4;
  private lightning: LightningState = {
    active: false,
    cooldown: 6.5,
    age: 0,
    duration: 0.68,
    xRatio: 0.72,
    peak: 0.22,
    dual: true,
    hasBolt: true,
    boltX: new Float32Array(MAX_LIGHTNING_BOLT_PTS),
    boltY: new Float32Array(MAX_LIGHTNING_BOLT_PTS),
    boltCount: 0,
  };

  // Embers state (hearth thermal buoyancy + cooling sparks)
  private embers: EmberParticle[] = [];

  // Abyss state (upper refractive water caustics + marine snow + buoyant micro-bubbles)
  private caustics: AbyssCaustic[] = [];
  private marineDust: MarineDust[] = [];
  private bubbles: AbyssBubble[] = [];

  constructor(initial: BackdropRenderConfig) {
    this.config = { ...initial };
    this.initPools();
  }

  private initPools(): void {
    this.settledSnow = Array.from({ length: MAX_SETTLED_SNOW }, () => ({
      active: false, x: 0, y: 0, r: 0, age: 0, duration: 1, alpha: 0,
    }));
    this.snowClumps = Array.from({ length: MAX_SNOW_CLUMPS }, () => ({
      active: false, x: 0, y: 0, vx: 0, vy: 0, r: 2.5, alpha: 0, age: 0, duration: 1.5, shattered: false,
    }));
    this.snowPuffs = Array.from({ length: MAX_SNOW_PUFFS }, () => ({
      active: false, x: 0, y: 0, vx: 0, vy: 0, r: 1.5, alpha: 0, age: 0, duration: 0.8,
    }));
    this.snowMeltRipples = Array.from({ length: MAX_SNOW_MELT_RIPPLES }, () => ({
      active: false, x: 0, y: 0, age: 0, duration: 1.2, maxR: 16, alpha: 0,
    }));
    this.splashes = Array.from({ length: MAX_RAIN_SPLASHES }, () => ({
      active: false, x: 0, y: 0, vx: 0, vy: 0, age: 0, duration: 0.4, size: 1, alpha: 0,
    }));
    this.meteorSparks = Array.from({ length: MAX_METEOR_SPARKS }, () => ({
      active: false, x: 0, y: 0, vx: 0, vy: 0, age: 0, duration: 0.4, size: 1, alpha: 0,
    }));
    this.trailBeads = Array.from({ length: MAX_TRAIL_BEADS }, () => ({
      active: false, x: 0, y: 0, r: 0.8, age: 0, duration: 6, alpha: 0,
    }));
  }

  public getConfig(): BackdropRenderConfig {
    return this.config;
  }

  public setLedges(ledges: readonly BackdropLedge[]): boolean {
    const next = ledges.filter((lg) => lg.right - lg.left >= 28).slice(0, 10);
    const changed =
      next.length !== this.ledges.length ||
      next.some(
        (lg, i) =>
          Math.abs(lg.left - this.ledges[i].left) >= 1 ||
          Math.abs(lg.right - this.ledges[i].right) >= 1 ||
          Math.abs(lg.y - this.ledges[i].y) >= 1,
      );
    this.ledges = next;
    if (this.config.effect === 'snow') {
      this.syncSnowLedgeCaps(intensityTier(this.config.intensity), this.config.variant === 'preview');
      this.pruneSettledSnowForLedges();
    }
    return changed;
  }

  public setPointer(x: number, y: number, vx: number, vy: number, active: boolean): void {
    this.snowPointer.active = active;
    if (!active) {
      this.snowPointer.vx = 0;
      this.snowPointer.vy = 0;
      this.snowPointer.dwell = 0;
      return;
    }
    const moved = Math.hypot(x - this.snowPointer.x, y - this.snowPointer.y);
    this.snowPointer.x = x;
    this.snowPointer.y = y;
    this.snowPointer.vx = clamp(vx, -520, 520);
    this.snowPointer.vy = clamp(vy, -520, 520);
    if (moved > 8) this.snowPointer.dwell = 0;
    this.snowPointer.lastUpdated = this.elapsed;
  }

  public setSnowEventListener(listener: ((ev: SnowSoundEvent) => void) | null): void {
    this.snowEventListener = listener;
  }

  public setSoundEventListener(listener: ((ev: BackdropSoundEvent) => void) | null): void {
    this.soundEventListener = listener;
  }

  private emitSoundEvent(ev: BackdropSoundEvent): void {
    this.soundEventListener?.(ev);
    if (ev.effect === 'snow' && this.snowEventListener) {
      this.snowEventListener({ type: ev.type, intensity: ev.intensity, xRatio: ev.xRatio });
    }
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
      this.staticSkyKey = '';
      this.snowDriftDirty = true;
      this.snowDriftLastBake = -1;
      this.snowDriftCacheKey = '';
    }
    if ((effectChanged || intensityChanged || variantChanged || rmChanged) && this.width > 0 && this.height > 0) {
      this.staticSkyKey = '';
      this.snowDriftDirty = true;
      this.snowDriftLastBake = -1;
      this.snowDriftCacheKey = '';
      this.rebuildScene();
    }
  }

  // Adaptive internal canvas scale: keeps ambient layers crisp while capping total backing pixels on 2K/4K/high-DPI screens.
  public recommendedDpr(deviceDpr: number, cssW?: number, cssH?: number): number {
    const dpr = Math.max(1, deviceDpr || 1);
    if (this.config.variant === 'preview') return Math.min(dpr, 1.5);
    if (this.config.effect === 'abyss') {
      if (cssW && cssH && cssW > 0 && cssH > 0) {
        const area = cssW * cssH;
        if (area > 1_250_000) return clamp(Math.sqrt(1_250_000 / area), 0.45, 0.75);
      }
      return 0.75;
    }
    if (cssW && cssH && cssW > 0 && cssH > 0) {
      const maxPixels = this.config.effect === 'embers' ? 1_350_000 : 1_650_000;
      const area = cssW * cssH;
      if (area > maxPixels) {
        return clamp(Math.sqrt(maxPixels / area), 0.35, 1);
      }
    }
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
          return tier === 0 ? 28 : 30;
        }
        return isPreview ? 20 : tier === 0 ? 10 : 12;
      case 'abyss':
        return isPreview ? 22 : tier === 0 ? 16 : tier === 1 ? 18 : 22;
      case 'embers':
        return isPreview ? 24 : tier === 0 ? 20 : tier === 1 ? 24 : 26;
      case 'snow':
        return isPreview ? 26 : tier === 0 ? 22 : tier === 1 ? 26 : 28.8;
      case 'rain':
        return isPreview ? 26 : tier === 0 ? 22 : tier === 1 ? 26 : 28.8;
    }
  }

  public resize(width: number, height: number): void {
    const w = Math.max(1, Math.round(width));
    const h = Math.max(1, Math.round(height));
    if (w === this.width && h === this.height && this.hasSceneForCurrentEffect()) return;
    this.width = w;
    this.height = h;
    this.cachedSnowDriftGrad = null;
    this.staticSkyKey = '';
    this.snowDriftDirty = true;
    this.snowDriftLastBake = -1;
    this.snowDriftCacheKey = '';
    this.rebuildScene();
  }

  private hasSceneForCurrentEffect(): boolean {
    switch (this.config.effect) {
      case 'none': return true;
      case 'meteors': return this.stars.length > 0;
      case 'snow': return this.snow.length > 0;
      case 'rain': return this.rain.length > 0;
      case 'embers': return this.embers.length > 0;
      case 'abyss': return this.caustics.length > 0;
    }
  }

  private ensureSprites(): SpriteBank | null {
    if (typeof document === 'undefined') return null;
    const theme = this.config.theme;
    if (!this.sprites || this.sprites.theme !== theme) {
      if (!SHARED_SPRITES[theme]) {
        SHARED_SPRITES[theme] = createEmptySpriteBank(theme);
      }
      this.sprites = SHARED_SPRITES[theme] ?? null;
    }
    if (this.sprites && this.config.effect !== 'none') {
      populateSpritesForEffect(this.sprites, this.config.effect);
    }
    return this.sprites;
  }

  // Biases screen-glass elements toward margins & right/left viewing zones while keeping gentle presence across the whole glass.
  private pickGlassX(w: number, isPreview: boolean): number {
    if (isPreview) return w * (0.04 + this.rng() * 0.92);
    const zone = this.rng();
    if (zone < 0.36) return w * (0.015 + this.rng() * 0.24); // left third / sidebar
    if (zone < 0.78) return w * (0.64 + this.rng() * 0.345); // right third (open terminal margin, matches reference)
    return w * (0.255 + this.rng() * 0.385); // sparse center reading glass
  }

  private spawnTrailBead(x: number, y: number, r: number, alpha: number): void {
    const slot = this.trailBeads[this.nextTrailBeadIdx];
    this.nextTrailBeadIdx = (this.nextTrailBeadIdx + 1) % MAX_TRAIL_BEADS;
    slot.active = true;
    slot.x = x;
    slot.y = y;
    slot.r = r;
    slot.age = 0;
    slot.duration = 4.2 + this.rng() * 5.2;
    slot.alpha = alpha;
  }

  private triggerLightning(tier: IntensityTier, isPreview: boolean): void {
    const lt = this.lightning;
    lt.active = true;
    lt.age = 0;
    lt.duration = isPreview ? 0.56 + this.rng() * 0.22 : 0.60 + this.rng() * 0.32;
    lt.xRatio = this.rng() < 0.6 ? 0.62 + this.rng() * 0.30 : 0.10 + this.rng() * 0.32;
    lt.peak = tier === 0 ? 0.11 : tier === 1 ? 0.17 : 0.23;
    lt.dual = this.rng() < 0.68;
    lt.hasBolt = tier >= 1 && this.rng() < (tier === 2 ? 0.65 : 0.45);
    if (lt.hasBolt && this.width > 0 && this.height > 0) {
      const pts = 5 + Math.floor(this.rng() * 3);
      lt.boltCount = Math.min(MAX_LIGHTNING_BOLT_PTS, pts);
      let bx = lt.xRatio * this.width;
      let by = 0;
      const maxH = this.height * (isPreview ? 0.46 : 0.30);
      const stepY = maxH / Math.max(1, lt.boltCount - 1);
      for (let i = 0; i < lt.boltCount; i++) {
        lt.boltX[i] = bx;
        lt.boltY[i] = by;
        bx += (this.rng() - 0.48) * (isPreview ? 18 : 34);
        by += stepY * (0.78 + this.rng() * 0.44);
      }
    } else {
      lt.boltCount = 0;
    }
    this.emitSoundEvent({
      effect: 'rain',
      type: 'lightning',
      intensity: clamp(lt.peak / 0.23, 0.35, 1),
      xRatio: clamp(lt.xRatio, 0, 1),
    });
  }

  // Smooth bell envelope [0..1] for transient winter wind gusts.
  private evalSnowGustStrength(): { boostX: number; liftY: number; norm: number } {
    const g = this.snowGust;
    if (!g.active || g.duration <= 0) return { boostX: 0, liftY: 0, norm: 0 };
    const p = clamp(g.age / g.duration, 0, 1);
    const env = Math.sin(p * Math.PI);
    const shaped = env * env * (0.72 + 0.28 * Math.sin(p * Math.PI * 2.4));
    return {
      boostX: g.dir * g.strength * shaped,
      liftY: g.lift * shaped,
      norm: shaped,
    };
  }

  // Coherent 2D wind + traveling gust + divergence-free vortex curl field + transient gust envelope for snow aerodynamics.
  private sampleSnowWind(
    x: number,
    y: number,
    t: number,
    tier: IntensityTier,
    isPreview: boolean,
  ): { wx: number; wy: number } {
    const scale = isPreview ? 0.62 : 1;
    const baseWx = (tier === 2 ? 17 : tier === 1 ? 12 : 8) * scale;
    // Traveling gust front sweeping smoothly across the viewport
    const gustPhase = t * 0.34 - x * 0.0021 + y * 0.00085;
    const gustWave = Math.sin(gustPhase) * 0.65 + Math.sin(gustPhase * 0.47 + 1.4) * 0.35;
    const gustAmp = (tier === 2 ? 20 : tier === 1 ? 14 : 8) * scale;

    // Divergence-free streamfunction curl: nearby snowflakes swirl together in coherent eddies
    const kx1 = 0.0042;
    const ky1 = 0.0054;
    const p1 = x * kx1 - t * 0.42;
    const q1 = y * ky1 + t * 0.24;
    const eddy1X = Math.cos(p1) * Math.cos(q1);
    const eddy1Y = Math.sin(p1) * Math.sin(q1);

    const kx2 = 0.0076;
    const ky2 = 0.0068;
    const p2 = x * kx2 + t * 0.31 + 2.1;
    const q2 = y * ky2 - t * 0.28 + 0.7;
    const eddy2X = Math.cos(p2) * Math.sin(q2);
    const eddy2Y = -Math.sin(p2) * Math.cos(q2);

    const eddyAmp = (tier === 2 ? 21 : tier === 1 ? 14 : 8) * scale;
    const burst = this.evalSnowGustStrength();
    const wx = baseWx + gustWave * gustAmp + burst.boostX * scale + (eddy1X * 0.68 + eddy2X * 0.32) * eddyAmp;
    const wy = (eddy1Y * 0.68 + eddy2Y * 0.32) * eddyAmp * 0.58 + burst.liftY * scale;
    return { wx, wy };
  }

  // Evaluates warm streetlamp illumination proximity [0..1] near viewport right/bottom-right fairy-tale margins (outside text center).
  private evalSnowWarmth(x: number, y: number, w: number, h: number, tier: IntensityTier, isPreview: boolean): number {
    if (tier === 0 || w <= 0 || h <= 0) return 0;
    const lx1 = w * (isPreview ? 0.86 : 0.91);
    const ly1 = h * (isPreview ? 0.26 : 0.22);
    const r1 = Math.max(w, h) * (isPreview ? 0.42 : 0.28);
    const d1 = Math.hypot(x - lx1, y - ly1) / r1;
    let warm = d1 < 1 ? (1 - d1 * d1) * (1 - d1 * d1) : 0;

    if (tier === 2) {
      const lx2 = w * (isPreview ? 0.14 : 0.86);
      const ly2 = h * (isPreview ? 0.78 : 0.86);
      const r2 = Math.max(w, h) * (isPreview ? 0.36 : 0.24);
      const d2 = Math.hypot(x - lx2, y - ly2) / r2;
      if (d2 < 1) {
        const w2 = (1 - d2 * d2) * (1 - d2 * d2) * 0.88;
        if (w2 > warm) warm = w2;
      }
    }
    return clamp(warm, 0, 1);
  }

  private syncSnowLedgeCaps(tier: IntensityTier, isPreview: boolean): void {
    if (tier === 0 || this.ledges.length === 0) {
      this.snowLedgeCaps = [];
      return;
    }
    const maxH = isPreview ? (tier === 2 ? 3.8 : 2.6) : (tier === 2 ? 6.2 : 4.0);
    const nextCaps: SnowLedgeCap[] = [];
    for (const lg of this.ledges) {
      const span = lg.right - lg.left;
      if (span < 28) continue;
      const cols = Math.max(4, Math.min(96, Math.ceil(span / LEDGE_SNOW_BUCKET_PX) + 1));
      // Reuse existing heights if ledge position is virtually unchanged
      const existing = this.snowLedgeCaps.find(
        (c) => Math.abs(c.left - lg.left) < 6 && Math.abs(c.right - lg.right) < 6 && Math.abs(c.y - lg.y) < 4 && c.heights.length === cols,
      );
      if (existing) {
        existing.left = lg.left;
        existing.right = lg.right;
        existing.y = lg.y;
        existing.maxH = maxH;
        nextCaps.push(existing);
        continue;
      }
      const heights = new Float32Array(cols);
      // Seed a delicate initial snow veil along the ledge so it looks gently dusted from frame 1
      for (let i = 0; i < cols; i++) {
        const u = cols > 1 ? i / (cols - 1) : 0.5;
        const edgeFade = Math.sin(u * Math.PI);
        const ripple = 0.5 + 0.5 * Math.sin(u * Math.PI * 5.2 + lg.y * 0.05);
        heights[i] = edgeFade * (0.28 + 0.34 * ripple) * (maxH * 0.52);
      }
      nextCaps.push({ left: lg.left, right: lg.right, y: lg.y, heights, maxH });
    }
    this.snowLedgeCaps = nextCaps;
  }

  private pruneSettledSnowForLedges(): void {
    if (this.ledges.length === 0) {
      for (const s of this.settledSnow) s.active = false;
      return;
    }
    for (const s of this.settledSnow) {
      if (!s.active) continue;
      let supported = false;
      for (let i = 0; i < this.ledges.length; i++) {
        const lg = this.ledges[i];
        if (Math.abs(s.y - lg.y) <= 4 && s.x >= lg.left - 4 && s.x <= lg.right + 4) {
          supported = true;
          break;
        }
      }
      if (!supported) s.active = false;
    }
  }

  private spawnSnowClump(x: number, y: number, r: number, windWx: number): void {
    for (let i = 0; i < this.snowClumps.length; i++) {
      const c = this.snowClumps[i];
      if (!c.active) {
        c.active = true;
        c.x = x;
        c.y = y + 1;
        c.vx = windWx * 0.32 + (this.rng() - 0.5) * 14;
        c.vy = 18 + this.rng() * 14;
        c.r = clamp(r, 2.4, 4.6);
        c.alpha = 0.72 + this.rng() * 0.2;
        c.age = 0;
        c.duration = 1.35 + this.rng() * 0.65;
        c.shattered = false;
        this.emitSoundEvent({
          effect: 'snow',
          type: 'clump',
          intensity: clamp(c.r / 4.6, 0.35, 1),
          xRatio: this.width > 0 ? clamp(x / this.width, 0, 1) : 0.5,
        });
        return;
      }
    }
  }

  private spawnSnowPuffs(x: number, y: number, vx: number, vy: number, count: number): void {
    let spawned = 0;
    for (let i = 0; i < this.snowPuffs.length && spawned < count; i++) {
      const p = this.snowPuffs[i];
      if (!p.active) {
        const ang = this.rng() * Math.PI * 2;
        const spd = 12 + this.rng() * 34;
        p.active = true;
        p.x = x + (this.rng() - 0.5) * 5;
        p.y = y + (this.rng() - 0.5) * 4;
        p.vx = vx * 0.42 + Math.cos(ang) * spd;
        p.vy = vy * 0.28 + Math.sin(ang) * spd * 0.65;
        p.r = 1.1 + this.rng() * 1.9;
        p.alpha = 0.48 + this.rng() * 0.28;
        p.age = 0;
        p.duration = 0.65 + this.rng() * 0.55;
        spawned++;
      }
    }
  }

  private spawnSnowMeltRipple(x: number, y: number): void {
    for (let i = 0; i < this.snowMeltRipples.length; i++) {
      const mr = this.snowMeltRipples[i];
      if (!mr.active) {
        mr.active = true;
        mr.x = x;
        mr.y = y;
        mr.age = 0;
        mr.duration = 1.15 + this.rng() * 0.45;
        mr.maxR = 14 + this.rng() * 10;
        mr.alpha = 0.18 + this.rng() * 0.08;
        return;
      }
    }
  }

  // Coherent rising convective thermal plume for hearth embers.
  private sampleEmberPlume(x: number, y: number, t: number, isPreview: boolean): { vx: number; vy: number } {
    const scale = isPreview ? 0.64 : 1;
    const nx = x * 0.0052;
    const ny = y * 0.0046;
    const swirlX =
      Math.sin(ny + t * 0.95 + Math.sin(nx * 0.8 - t * 0.35)) * 22 +
      Math.cos(nx * 1.4 - ny * 0.9 + t * 1.35) * 12;
    const liftY = -8 - 10 * Math.sin(nx * 1.2 + t * 0.65);
    return { vx: swirlX * scale, vy: liftY * scale };
  }

  private buildConstellations(w: number, h: number, tier: IntensityTier, variant: BackdropVariant): Constellation[] {
    if (tier === 0) return [];
    const list: Constellation[] = [];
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
        const angle = -Math.PI * (0.16 + this.rng() * 0.68);
        const speed = (38 + this.rng() * 68) * strength;
        sp.active = true;
        sp.x = x + (this.rng() - 0.5) * 3;
        sp.y = y;
        sp.vx = Math.cos(angle) * speed;
        sp.vy = Math.sin(angle) * speed;
        sp.age = 0;
        sp.duration = 0.24 + this.rng() * 0.22;
        sp.size = (0.85 + this.rng() * 1.05) * (strength > 0.9 ? 1 : 0.82);
        sp.alpha = 0.52 + this.rng() * 0.34;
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

  private createEmber(w: number, h: number, tier: IntensityTier, isPreview: boolean, scatterY: boolean): EmberParticle {
    const p = this.rng();
    const layer: 0 | 1 | 2 = tier === 0
      ? (p < 0.58 ? 0 : 1)
      : tier === 1
        ? (p < 0.44 ? 0 : p < 0.88 ? 1 : 2)
        : (p < 0.36 ? 0 : p < 0.82 ? 1 : 2);
    let x: number;
    if (isPreview) {
      x = w * (0.06 + this.rng() * 0.88);
    } else {
      // Bias spawn toward hearth bottom corners & open margins while allowing natural drift across width
      const zone = this.rng();
      if (zone < 0.38) x = w * (0.02 + this.rng() * 0.26);
      else if (zone < 0.80) x = w * (0.64 + this.rng() * 0.34);
      else x = w * (0.28 + this.rng() * 0.36);
    }
    const lifeProgress = scatterY ? this.rng() * 0.86 : 0;
    const y = scatterY
      ? h * (1.02 - lifeProgress * (layer === 0 ? 0.92 : 0.78))
      : h + 4 + this.rng() * 18;
    const temp = clamp(1.0 - lifeProgress * (0.78 + this.rng() * 0.22), 0.12, 1.0);
    const scale = isPreview ? 0.78 : 1;
    const size = layer === 0
      ? (1.0 + this.rng() * 0.8) * scale
      : layer === 1
        ? (1.6 + this.rng() * 1.4) * scale
        : (3.2 + this.rng() * 2.4) * scale;
    const buoyancy = (layer === 0 ? 22 + this.rng() * 16 : layer === 1 ? 34 + this.rng() * 28 : 26 + this.rng() * 18) * (isPreview ? 0.68 : 1);
    return {
      x,
      y,
      vx: (this.rng() - 0.5) * 14,
      vy: -buoyancy * (0.5 + 0.5 * temp),
      temp,
      coolingRate: layer === 0 ? 0.08 + this.rng() * 0.07 : layer === 1 ? 0.11 + this.rng() * 0.09 : 0.09 + this.rng() * 0.07,
      buoyancy,
      drag: layer === 0 ? 1.85 : layer === 1 ? 1.35 : 1.15,
      size,
      layer,
      flickerPhase: this.rng() * Math.PI * 2,
      flickerFreq: 3.4 + this.rng() * 5.2,
      alpha: layer === 0 ? 0.42 + this.rng() * 0.24 : layer === 1 ? 0.62 + this.rng() * 0.26 : 0.24 + this.rng() * 0.18,
    };
  }

  private createGlassSnow(w: number, h: number, isPreview: boolean, scatterAge: boolean): GlassSnowFlake {
    const x = this.pickGlassX(w, isPreview);
    const y = h * (0.05 + this.rng() * 0.86);
    const duration = 5.5 + this.rng() * 6.5;
    return {
      x,
      y,
      r: (isPreview ? 5.2 : 7.4) + this.rng() * (isPreview ? 2.6 : 4.2),
      rot: this.rng() * Math.PI * 2,
      age: scatterAge ? this.rng() * duration * 0.85 : 0,
      duration,
      meltStart: 0.56 + this.rng() * 0.16,
      slipSpeed: 2.2 + this.rng() * 3.8,
      alpha: 0.30 + this.rng() * 0.20,
      colorIdx: Math.floor(this.rng() * 5),
    };
  }

  private rebuildScene(): void {
    const { effect, variant, intensity } = this.config;
    const tier = intensityTier(intensity);
    const isPreview = variant === 'preview';
    const w = this.width;
    const h = this.height;
    const area = w * h;
    const seedMap: Record<BackdropEffect, number> = {
      none: 1,
      meteors: 0x1e7e0a11,
      snow: 0x50c01d23,
      rain: 0x2a14d289,
      embers: 0xe3b37a45,
      abyss: 0xab755c67,
    };
    this.rng = mulberry32(seedMap[effect] ^ (isPreview ? 0x9e3779b9 : 0));
    this.elapsed = 0;
    this.snowDriftDirty = true;
    this.snowDriftLastBake = -1;
    this.snowDriftCacheKey = '';

    this.stars = [];
    this.constellations = [];
    this.meteors = [];
    this.snow = [];
    this.glassSnow = [];
    this.snowLedgeCaps = [];
    this.rain = [];
    this.ripples = [];
    this.glassBeads = [];
    this.droplets = [];
    this.embers = [];
    this.caustics = [];
    this.marineDust = [];
    this.bubbles = [];
    this.snowDrift = new Float32Array(0);
    this.snowDriftCap = new Float32Array(0);
    this.nextTrailBeadIdx = 0;
    this.lightning.active = false;
    this.lightning.age = 0;
    this.lightning.boltCount = 0;
    this.snowGust.active = false;
    this.snowGust.age = 0;
    this.snowGust.cooldown = isPreview ? 5.5 : 9 + this.rng() * 8;
    this.nextClumpCooldown = isPreview ? 4.2 : 6.5 + this.rng() * 5.5;
    this.nextRainSplashAudioAt = 0.2;
    this.nextEmberAudioAt = 0.35;
    this.nextAbyssAudioAt = 0.6;
    for (const s of this.settledSnow) s.active = false;
    for (const c of this.snowClumps) c.active = false;
    for (const p of this.snowPuffs) p.active = false;
    for (const mr of this.snowMeltRipples) mr.active = false;
    for (const sp of this.splashes) sp.active = false;
    for (const ms of this.meteorSparks) ms.active = false;
    for (const tb of this.trailBeads) tb.active = false;

    if (effect === 'none') return;

    if (effect === 'meteors') {
      const baseStars = isPreview
        ? clamp(Math.round(area / 2600), 26, 62)
        : clamp(Math.round(area / 15500), 58, 108);
      const densityScale = tier === 0 ? 1.0 : tier === 1 ? 1.32 : 1.66;
      const starCount = Math.min(isPreview ? 88 : 185, Math.round(baseStars * densityScale));
      const brightRate = tier === 0 ? 0.16 : tier === 1 ? 0.22 : 0.28;
      for (let i = 0; i < starCount; i++) {
        const bright = this.rng() < brightRate;
        const sx = this.rng() * w;
        const sy = this.rng() * h * (isPreview ? 1 : 0.94);
        const cross = bright && this.rng() < (tier === 2 ? 0.74 : 0.62);
        this.stars.push({
          x: sx,
          y: sy,
          r: bright ? 1.2 + this.rng() * 0.65 : 0.65 + this.rng() * 0.72,
          baseAlpha: bright ? 0.36 + this.rng() * 0.2 : 0.16 + this.rng() * 0.2,
          atten: focalAttenuation(sx, sy, w, h, variant),
          twinkleSpeed: 0.55 + this.rng() * 1.25,
          phase: this.rng() * Math.PI * 2,
          colorIdx: Math.floor(this.rng() * 4),
          cross,
          staticBaked: !bright && !cross && (i % 5 !== 0),
        });
      }
      this.constellations = this.buildConstellations(w, h, tier, variant);
      if (this.config.reducedMotion) {
        this.meteors.push(this.createMeteor(true, 0));
        if (tier >= 1) this.meteors.push(this.createMeteor(true, 1));
      } else {
        this.nextMeteorIn = isPreview ? 0.14 : tier === 2 ? 0.24 : 0.42;
      }
      return;
    }

    if (effect === 'snow') {
      this.initSnowDrift(w, h, tier, variant);
      this.syncSnowLedgeCaps(tier, isPreview);
      const baseCount = isPreview
        ? clamp(Math.round(area / 2150), 28, 60)
        : clamp(Math.round(area / 16200), 54, 92);
      const densityScale = tier === 0 ? 1.0 : tier === 1 ? 1.44 : 1.88;
      const count = Math.min(isPreview ? 96 : 182, Math.round(baseCount * densityScale));
      for (let i = 0; i < count; i++) {
        const p = this.rng();
        let layer: 0 | 1 | 2 | 3;
        if (tier === 0) {
          layer = p < 0.30 ? 0 : p < 0.66 ? 1 : p < 0.90 ? 2 : 3;
        } else if (tier === 1) {
          layer = p < 0.26 ? 0 : p < 0.60 ? 1 : p < 0.88 ? 2 : 3;
        } else {
          layer = p < 0.24 ? 0 : p < 0.56 ? 1 : p < 0.86 ? 2 : 3;
        }
        // Multi-depth crystalline snowflake silhouettes: distant ice dust -> small delicate crystals -> crisp tumbling snowflakes -> airy foreground hero dendrites
        const r = layer === 0
          ? (0.9 + this.rng() * 0.6) * (isPreview ? 0.88 : 1)
          : layer === 1
            ? (5.2 + this.rng() * 2.5) * (isPreview ? 0.68 : 1)
            : layer === 2
              ? (7.6 + this.rng() * 3.8) * (isPreview ? 0.66 : 1)
              : (11.2 + this.rng() * 4.6) * (isPreview ? 0.54 : 1);
        const terminalVy = (layer === 0
          ? 13 + this.rng() * 8
          : layer === 1
            ? 19 + this.rng() * 12
            : layer === 2
              ? 22 + this.rng() * 12
              : 31 + this.rng() * 15) * (isPreview ? 0.80 : 1);
        const drag = layer === 0 ? 2.9 : layer === 1 ? 2.05 : layer === 2 ? 2.15 : 1.25;
        // Strouhal-coupled vortex shedding flutter frequency: f_flutter ~ St * v_term / L
        const strouhal = 0.16 + this.rng() * 0.06;
        const charLen = clamp(r * 0.55, 1.4, 8.5);
        const flutterFreq = clamp((strouhal * terminalVy) / charLen, 0.75, 2.6);
        const alpha = layer === 0
          ? 0.24 + this.rng() * 0.16
          : layer === 1
            ? 0.34 + this.rng() * 0.18
            : layer === 2
              ? 0.42 + this.rng() * 0.20
              : 0.20 + this.rng() * 0.13;
        const sx = this.rng() * w;
        const sy = this.rng() * h;
        const initWind = this.sampleSnowWind(sx, sy, 0, tier, isPreview);
        this.snow.push({
          x: sx,
          y: sy,
          vx: initWind.wx * (layer === 0 ? 0.75 : 0.95),
          vy: terminalVy + initWind.wy * 0.35,
          layer,
          r,
          terminalVy,
          drag,
          flutterAmp: layer === 2 ? 22 + this.rng() * 16 : layer === 1 ? 15 + this.rng() * 12 : layer === 3 ? 12 + this.rng() * 10 : 6 + this.rng() * 6,
          flutterFreq,
          phase: this.rng() * Math.PI * 2,
          rot: this.rng() * Math.PI * 2,
          rotSpeed: (this.rng() - 0.5) * (layer === 3 ? 0.65 : 1.15),
          tiltPhase: this.rng() * Math.PI * 2,
          tiltSpeed: 0.85 + this.rng() * 1.25,
          alpha,
          colorIdx: Math.floor(this.rng() * 3),
          shapeIdx: Math.floor(this.rng() * 5),
        });
      }

      // Cold-glass clinging & slowly melting snowflakes (medium & high tiers)
      if (tier >= 1) {
        const glassCount = isPreview ? (tier === 2 ? 6 : 3) : (tier === 2 ? 15 : 9);
        for (let i = 0; i < glassCount; i++) {
          this.glassSnow.push(this.createGlassSnow(w, h, isPreview, true));
        }
      }

      if (tier >= 1 && this.ledges.length > 0) {
        const seedCount = tier === 2 ? 16 : 8;
        for (let i = 0; i < seedCount; i++) {
          const lg = this.ledges[i % this.ledges.length];
          if (lg.right - lg.left < 24) continue;
          const sx = lg.left + 10 + this.rng() * (lg.right - lg.left - 20);
          this.spawnSettledSnow(sx, lg.y, 1.8 + this.rng() * 1.4);
        }
      }
      return;
    }

    if (effect === 'rain') {
      const baseCount = isPreview
        ? clamp(Math.round(area / 2200), 28, 56)
        : clamp(Math.round(area / 16000), 54, 88);
      const densityScale = tier === 0 ? 1.0 : tier === 1 ? 1.42 : 1.92;
      const count = Math.min(isPreview ? 90 : 172, Math.round(baseCount * densityScale));
      const lenScale = isPreview ? 0.64 : 1;
      const spdScale = isPreview ? 0.72 : 1;
      for (let i = 0; i < count; i++) {
        const p = this.rng();
        const layer: 0 | 1 | 2 = tier === 2 && p > 0.85 ? 2 : p < 0.54 ? 0 : 1;
        this.rain.push({
          x: this.rng() * (w + h * 0.22),
          y: this.rng() * h,
          layer,
          len: (layer === 0 ? 22 + this.rng() * 16 : layer === 1 ? 38 + this.rng() * 24 : 56 + this.rng() * 28) * lenScale,
          speed: (layer === 0 ? 290 + this.rng() * 90 : layer === 1 ? 430 + this.rng() * 130 : 560 + this.rng() * 150) * spdScale,
          width: layer === 0 ? 0.72 : layer === 1 ? 1.0 : 1.3,
          alpha: layer === 0 ? 0.13 + this.rng() * 0.08 : layer === 1 ? 0.21 + this.rng() * 0.12 : 0.28 + this.rng() * 0.14,
        });
      }

      // Static condensation micro-beads across screen glass (coalesced by passing sliding drops)
      const beadCount = isPreview
        ? (tier === 0 ? 14 : tier === 1 ? 24 : 34)
        : (tier === 0 ? 32 : tier === 1 ? 58 : 88);
      for (let i = 0; i < beadCount; i++) {
        const bx = this.pickGlassX(w, isPreview);
        const by = h * (0.04 + this.rng() * 0.90);
        const baseR = (isPreview ? 0.85 : 1.05) + this.rng() * (isPreview ? 0.85 : 1.25);
        this.glassBeads.push({
          x: bx,
          y: by,
          r: baseR,
          maxR: baseR + 0.65 + this.rng() * 0.55,
          growthRate: 0.012 + this.rng() * 0.022,
          alpha: 0.26 + this.rng() * 0.26,
          age: 1.5 + this.rng() * 3.0,
        });
      }

      // Active stick-slip glass raindrops leaving wet vertical trails + detached micro-beads
      const dropCount = isPreview
        ? (tier === 0 ? 4 : tier === 1 ? 6 : 9)
        : (tier === 0 ? 7 : tier === 1 ? 13 : 20);
      for (let i = 0; i < dropCount; i++) {
        const dx = this.pickGlassX(w, isPreview);
        const dy = h * (0.10 + this.rng() * 0.74);
        const sliding = i % 2 === 0;
        const mass = sliding ? 0.92 + this.rng() * 0.45 : 0.54 + this.rng() * 0.34;
        const r = (isPreview ? 2.1 : 2.9) * Math.cbrt(mass);
        const trailX = new Float32Array(DROPLET_TRAIL_LEN);
        const trailY = new Float32Array(DROPLET_TRAIL_LEN);
        const wobblePhase = this.rng() * Math.PI * 2;
        let trailCount = 1;
        if (sliding || i % 3 === 1) {
          // Pre-populate realistic vertical wet trail & hanging micro-beads so frame 1 / reducedMotion reads immediately
          const seedPts = Math.min(DROPLET_TRAIL_LEN, (isPreview ? 8 : 14) + Math.floor(this.rng() * 8));
          const stepPx = isPreview ? 5.5 : 8.5;
          let tx = dx;
          let ty = dy - (seedPts - 1) * stepPx;
          trailCount = seedPts;
          for (let k = 0; k < seedPts; k++) {
            const frac = k / Math.max(1, seedPts - 1);
            const curY = ty + k * stepPx;
            const meander = Math.sin(curY * 0.045 + wobblePhase) * (isPreview ? 1.4 : 2.3) * (1 - frac);
            const curX = dx + meander;
            trailX[k] = curX;
            trailY[k] = curY;
            if (k > 0 && k < seedPts - 1 && k % 3 === 0 && curY > 0) {
              this.spawnTrailBead(
                curX + (this.rng() - 0.5) * 0.9,
                curY,
                (isPreview ? 0.75 : 0.95) + this.rng() * 0.65,
                (0.28 + this.rng() * 0.20) * (0.45 + 0.55 * frac),
              );
            }
            tx = curX;
          }
          void tx;
        } else {
          trailX[0] = dx;
          trailY[0] = dy;
        }
        this.droplets.push({
          x: dx,
          y: dy,
          vx: 0,
          vy: sliding ? 24 + this.rng() * 34 : 0,
          mass,
          critMass: 0.88 + this.rng() * 0.24,
          stopMass: 0.52 + this.rng() * 0.14,
          growthRate: 0.035 + this.rng() * 0.055,
          r,
          alpha: 0.44 + this.rng() * 0.30,
          sliding,
          holdTimer: sliding ? 0 : 0.8 + this.rng() * 3.4,
          wobblePhase,
          trailX,
          trailY,
          trailCount,
          trailDistAcc: 0,
          beadDistAcc: 0,
          nextBeadDist: (isPreview ? 11 : 16) + this.rng() * 14,
          trailFade: 1,
        });
      }

      // Initial lightning schedule: gentle first distant flash so user discovers it naturally, then long realistic intervals
      this.lightning.cooldown = isPreview ? 2.4 + this.rng() * 2.2 : 5.5 + this.rng() * 5.0;

      const seedRipples = tier === 2 ? 5 : 2;
      for (let i = 0; i < seedRipples; i++) {
        const rx = w * (0.10 + (i / Math.max(1, seedRipples)) * 0.80 + this.rng() * 0.06);
        const ry = h - (isPreview ? 6 + this.rng() * 12 : 8 + this.rng() * 22);
        this.ripples.push({
          x: rx,
          y: ry,
          age: 0.14 + this.rng() * 0.55,
          duration: 1.1 + this.rng() * 0.45,
          maxRx: isPreview ? 12 + this.rng() * 7 : 20 + this.rng() * 16,
          alpha: 0.28 + this.rng() * 0.10,
          doubleRing: tier >= 1,
        });
        if (tier >= 1) this.spawnRainSplash(rx, ry, 2, 0.85);
      }
      this.nextRippleIn = tier === 2 ? 0.14 : 0.24;
      return;
    }

    if (effect === 'embers') {
      const baseCount = isPreview
        ? clamp(Math.round(area / 2800), 22, 42)
        : clamp(Math.round(area / 22000), 38, 62);
      const densityScale = tier === 0 ? 1.0 : tier === 1 ? 1.45 : 1.95;
      const count = Math.min(isPreview ? 68 : 118, Math.round(baseCount * densityScale));
      for (let i = 0; i < count; i++) {
        this.embers.push(this.createEmber(w, h, tier, isPreview, true));
      }
      return;
    }

    if (effect === 'abyss') {
      const shaftCount = isPreview ? (tier === 0 ? 4 : 5) : (tier === 0 ? 4 : tier === 1 ? 6 : 8);
      for (let i = 0; i < shaftCount; i++) {
        const u = (i + 0.5) / shaftCount;
        this.caustics.push({
          xRatio: clamp(u + (this.rng() - 0.5) * 0.12, 0.06, 0.94),
          widthRatio: 0.12 + this.rng() * 0.13,
          heightRatio: (isPreview ? 0.58 : 0.44) + this.rng() * 0.22,
          angle: 0.14 + (this.rng() - 0.5) * 0.10,
          swayAmp: 0.025 + this.rng() * 0.035,
          swaySpeed: 0.14 + this.rng() * 0.14,
          pulseSpeed: 0.30 + this.rng() * 0.34,
          phase: this.rng() * Math.PI * 2,
          alpha: 0.065 + this.rng() * 0.045,
          colorIdx: i % 3,
        });
      }

      const dustBase = isPreview ? 24 : clamp(Math.round(area / 26000), 34, 58);
      const dustCount = Math.min(isPreview ? 48 : 96, Math.round(dustBase * (tier === 0 ? 1 : tier === 1 ? 1.38 : 1.75)));
      for (let i = 0; i < dustCount; i++) {
        this.marineDust.push({
          x: this.rng() * w,
          y: this.rng() * h,
          r: (isPreview ? 0.65 : 0.8) + this.rng() * 0.95,
          vx: (3.2 + this.rng() * 5.2) * (isPreview ? 0.72 : 1),
          swellAmp: 4 + this.rng() * 6,
          swellFreq: 0.28 + this.rng() * 0.35,
          phase: this.rng() * Math.PI * 2,
          alpha: 0.16 + this.rng() * 0.22,
        });
      }

      const bubbleCount = isPreview
        ? (tier === 0 ? 5 : tier === 1 ? 8 : 12)
        : (tier === 0 ? 7 : tier === 1 ? 13 : 19);
      for (let i = 0; i < bubbleCount; i++) {
        const r = (isPreview ? 1.5 : 2.0) + this.rng() * (tier === 2 ? 3.2 : 2.1);
        this.bubbles.push({
          x: this.pickGlassX(w, isPreview),
          y: this.rng() * h,
          r,
          // Stokes-like terminal rise velocity scales with radius
          vy: (12 + r * 5.8 + this.rng() * 6) * (isPreview ? 0.72 : 1),
          // Larger bubbles shed alternating wake vortices and wobble wider
          wobbleAmp: (4 + r * 3.2) * (isPreview ? 0.65 : 1),
          wobbleFreq: 1.35 + this.rng() * 1.15,
          phase: this.rng() * Math.PI * 2,
          alpha: 0.24 + this.rng() * 0.26,
        });
      }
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
        const first = this.createMeteor(false);
        this.meteors.push(first);
        this.emitSoundEvent({
          effect: 'meteors',
          type: 'meteor',
          intensity: clamp(first.peakAlpha, 0.4, 1),
          xRatio: w > 0 ? clamp(first.x / w, 0, 1) : 0.5,
        });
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
      const hasDrift = this.snowDrift.length > 1;
      const ledges = tier >= 1 ? this.ledges : [];
      const t = this.elapsed;

      // 0. Transient winter wind gust envelope (breaks monotonous steady fall with poetic gusts)
      const g = this.snowGust;
      if (g.active) {
        g.age += dt;
        if (g.age >= g.duration) {
          g.active = false;
          g.age = 0;
          g.cooldown = isPreview ? 6.5 + this.rng() * 5 : 13 + this.rng() * 13;
        }
      } else if (tier >= 1) {
        g.cooldown -= dt;
        if (g.cooldown <= 0) {
          g.active = true;
          g.age = 0;
          g.duration = 3.2 + this.rng() * 2.0;
          g.dir = this.rng() < 0.78 ? 1 : -1;
          g.strength = (tier === 2 ? 42 : 28) + this.rng() * (tier === 2 ? 24 : 14);
          g.lift = -(6 + this.rng() * 8);
          this.emitSoundEvent({
            effect: 'snow',
            type: 'gust',
            intensity: clamp(g.strength / 66, 0.35, 1),
            xRatio: g.dir > 0 ? 0.35 : 0.65,
          });
        }
      }

      // Decay pointer wake smoothly if mouse stops moving; accumulate gentle dwell for vivid palm-melt halo
      const ptr = this.snowPointer;
      if (ptr.active) {
        const decay = Math.exp(-5.5 * dt);
        ptr.vx *= decay;
        ptr.vy *= decay;
        const speed = Math.hypot(ptr.vx, ptr.vy);
        if (speed < 12 && t - ptr.lastUpdated < 6) {
          ptr.dwell += dt;
        } else {
          ptr.dwell = 0;
        }
      }
      const ptrActive = !isPreview && ptr.active && t - ptr.lastUpdated < 8;
      const ptrWakeActive = ptrActive && Math.hypot(ptr.vx, ptr.vy) > 10;

      for (const f of this.snow) {
        const prevY = f.y;
        const wind = this.sampleSnowWind(f.x, f.y, t, tier, isPreview);
        const depthScale = f.layer === 0 ? 0.56 : f.layer === 1 ? 0.94 : f.layer === 2 ? 1.05 : 1.36;

        // Planar falling-leaf flutter: tilt angle couples horizontal aerodynamic lift & vertical braking
        const tilt = Math.sin(t * f.flutterFreq + f.phase);
        const flutterX = Math.sin(tilt * 1.9) * f.flutterAmp;
        const flutterBrake = Math.abs(tilt) * (f.layer === 2 ? 0.28 : f.layer === 1 ? 0.16 : 0.08);

        let targetVx = wind.wx * depthScale + flutterX;
        let targetVy = Math.max(4, f.terminalVy * (1 - flutterBrake) + wind.wy * depthScale);

        // Tactile pointer air-wake: sweeping cursor gently swirls nearby mid/near snowflakes
        if (ptrWakeActive && f.layer >= 1) {
          const dx = f.x - ptr.x;
          const dy = f.y - ptr.y;
          const dist2 = dx * dx + dy * dy;
          const radius = 92;
          if (dist2 < radius * radius && dist2 > 4) {
            const dist = Math.sqrt(dist2);
            const falloff = (1 - dist / radius) * (1 - dist / radius);
            const swirlFactor = f.layer === 3 ? 0.65 : 0.48;
            targetVx += (ptr.vx * 0.42 + (dx / dist) * 28) * falloff * swirlFactor;
            targetVy += (ptr.vy * 0.32 + (dy / dist) * 18) * falloff * swirlFactor;
          }
        }

        // Vivid-tier hover palm-melt easter egg: flake drifting onto a resting pointer gently melts into a faint frost halo
        if (tier === 2 && ptrActive && ptr.dwell > 0.45 && f.layer >= 1 && f.layer <= 2) {
          const dx = f.x - ptr.x;
          const dy = f.y - ptr.y;
          if (dx * dx + dy * dy < 196 && this.rng() < 0.18) {
            this.spawnSnowMeltRipple(f.x, f.y);
            f.y = -f.r * 2.4 - 6;
            f.x = this.rng() * w;
            continue;
          }
        }

        const blend = clamp(f.drag * dt, 0, 0.85);
        f.vx += (targetVx - f.vx) * blend;
        f.vy += (targetVy - f.vy) * blend;

        f.x += f.vx * dt;
        f.y += f.vy * dt;

        if (f.layer >= 1) {
          f.rot += (f.rotSpeed + wind.wx * (f.layer === 3 ? 0.006 : 0.011)) * dt;
          if (f.layer === 2) f.tiltPhase += f.tiltSpeed * dt;
        }

        // Physical landing on UI window ledges / card roofs -> builds soft 1D snow veil with angle-of-repose relaxation
        let landed = false;
        if (ledges.length > 0 && f.layer >= 1 && f.layer <= 2) {
          for (let li = 0; li < ledges.length; li++) {
            const lg = ledges[li];
            if (prevY <= lg.y && f.y >= lg.y && f.x >= lg.left + 8 && f.x <= lg.right - 8) {
              if (this.rng() < (tier === 2 ? 0.30 : 0.16)) {
                this.spawnSettledSnow(f.x, lg.y, clamp(f.r * 0.36, 1.8, 3.8));
                const cap = this.snowLedgeCaps[li];
                if (cap && cap.heights.length > 1) {
                  const col = clamp(Math.floor((f.x - cap.left) / LEDGE_SNOW_BUCKET_PX), 0, cap.heights.length - 1);
                  const gain = (tier === 2 ? 0.28 : 0.18) * (isPreview ? 0.6 : 1);
                  cap.heights[col] = Math.min(cap.maxH, cap.heights[col] + gain);
                  // Angle-of-repose neighbor smoothing
                  if (col > 0) {
                    const diff = cap.heights[col] - cap.heights[col - 1];
                    if (diff > 1.25) {
                      cap.heights[col] -= diff * 0.28;
                      cap.heights[col - 1] = Math.min(cap.maxH, cap.heights[col - 1] + diff * 0.28);
                    }
                  }
                  if (col + 1 < cap.heights.length) {
                    const diff = cap.heights[col] - cap.heights[col + 1];
                    if (diff > 1.25) {
                      cap.heights[col] -= diff * 0.28;
                      cap.heights[col + 1] = Math.min(cap.maxH, cap.heights[col + 1] + diff * 0.28);
                    }
                  }
                }
                landed = true;
                break;
              }
            }
          }
        }

        // Landing on bottom snowdrift heightmap -> locally raises drift with natural slope relaxation
        if (!landed && hasDrift) {
          const col = clamp(Math.floor(f.x / SNOW_BUCKET_PX), 0, this.snowDrift.length - 1);
          const surfaceY = h - this.snowDrift[col];
          if (f.y >= surfaceY) {
            const gain = (f.layer === 0 ? 0.14 : f.layer === 1 ? 0.28 : 0.38) * (isPreview ? 0.6 : 1);
            const prevHeight = this.snowDrift[col];
            this.snowDrift[col] = Math.min(this.snowDriftCap[col], prevHeight + gain);
            if (this.snowDrift[col] - prevHeight > 0.01) this.snowDriftDirty = true;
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

        const pad = f.r + 12;
        if (landed || f.y > h + pad) {
          f.y = -pad;
          f.x = this.rng() * w;
          const nw = this.sampleSnowWind(f.x, 0, t, tier, isPreview);
          f.vx = nw.wx * depthScale;
          f.vy = f.terminalVy;
        }
        if (f.x > w + pad) f.x = -pad;
        else if (f.x < -pad) f.x = w + pad;
      }

      // Ledge snow-clump shedding event (dramatic winter punctuation analogous to distant lightning in rain)
      if (tier >= 1 && this.snowLedgeCaps.length > 0) {
        const gustNorm = this.evalSnowGustStrength().norm;
        this.nextClumpCooldown -= dt * (1 + gustNorm * 2.2);
        if (this.nextClumpCooldown <= 0) {
          // Pick a heavily loaded ledge segment and shed a soft snow clump
          let bestCap: SnowLedgeCap | null = null;
          let bestCol = 0;
          let bestH = 0;
          for (const cap of this.snowLedgeCaps) {
            for (let ci = 1; ci < cap.heights.length - 1; ci++) {
              if (cap.heights[ci] > bestH) {
                bestH = cap.heights[ci];
                bestCap = cap;
                bestCol = ci;
              }
            }
          }
          if (bestCap && bestH >= bestCap.maxH * 0.34) {
            const cx = bestCap.left + bestCol * LEDGE_SNOW_BUCKET_PX;
            const cy = bestCap.y;
            const localWind = this.sampleSnowWind(cx, cy, t, tier, isPreview);
            this.spawnSnowClump(cx, cy, 2.4 + bestH * 0.34, localWind.wx);
            // Carve a soft notch in the shedded ledge snow so accumulation visibly breathes
            bestCap.heights[bestCol] *= 0.42;
            if (bestCol > 0) bestCap.heights[bestCol - 1] *= 0.72;
            if (bestCol + 1 < bestCap.heights.length) bestCap.heights[bestCol + 1] *= 0.72;
          }
          this.nextClumpCooldown = isPreview
            ? 5.5 + this.rng() * 4.5
            : (tier === 2 ? 7.5 + this.rng() * 7.0 : 12 + this.rng() * 10);
        }
      }

      // Advance falling snow clumps & mid-air powdery shatter puffs
      for (const c of this.snowClumps) {
        if (!c.active) continue;
        c.age += dt;
        c.vy += 175 * dt;
        c.vx *= Math.exp(-0.8 * dt);
        c.x += c.vx * dt;
        c.y += c.vy * dt;
        if (!c.shattered && c.age > 0.24) {
          c.shattered = true;
          this.spawnSnowPuffs(c.x, c.y, c.vx, c.vy, tier === 2 ? 7 : 5);
        }
        if (c.age >= c.duration || c.y > h + 12) {
          c.active = false;
        }
      }

      for (const p of this.snowPuffs) {
        if (!p.active) continue;
        p.age += dt;
        if (p.age >= p.duration) {
          p.active = false;
          continue;
        }
        p.vx *= Math.exp(-2.2 * dt);
        p.vy = p.vy * Math.exp(-1.6 * dt) + 28 * dt;
        p.x += p.vx * dt;
        p.y += p.vy * dt;
      }

      // Advance tactile melt ripples
      for (const mr of this.snowMeltRipples) {
        if (!mr.active) continue;
        mr.age += dt;
        if (mr.age >= mr.duration) mr.active = false;
      }

      // Advance cold-glass clinging & melting snowflakes
      for (let i = 0; i < this.glassSnow.length; i++) {
        const gs = this.glassSnow[i];
        gs.age += dt;
        const p = gs.age / gs.duration;
        if (p >= gs.meltStart) {
          gs.y += gs.slipSpeed * dt;
        }
        if (gs.age >= gs.duration) {
          this.glassSnow[i] = this.createGlassSnow(w, h, isPreview, false);
        }
      }

      // Advance ledge-settled snow dabs
      for (const s of this.settledSnow) {
        if (!s.active) continue;
        s.age += dt;
        if (s.age >= s.duration) s.active = false;
      }
      return;
    }

    if (this.config.effect === 'rain') {
      const slope = -0.16 + Math.sin(this.elapsed * 0.26) * 0.022;
      const ledges = tier >= 1 ? this.ledges : [];
      const puddleY = h - (isPreview ? 7 : 12);

      // 1. Slanted rain streaks + ledge/puddle micro-splashes
      for (const r of this.rain) {
        const prevY = r.y;
        r.x += r.speed * slope * dt;
        r.y += r.speed * dt;
        const tipX = r.x + r.len * slope;
        const tipY = r.y + r.len;

        let hit = false;
        if (ledges.length > 0 && r.layer >= 1) {
          for (let li = 0; li < ledges.length; li++) {
            const lg = ledges[li];
            if (prevY + r.len <= lg.y && tipY >= lg.y && tipX >= lg.left + 6 && tipX <= lg.right - 6) {
              if (this.rng() < (tier === 2 ? 0.20 : 0.10)) {
                this.spawnRainSplash(tipX, lg.y, tier === 2 ? 3 : 2, 0.80);
                hit = true;
                break;
              }
            }
          }
        }

        if (!hit && tipY >= puddleY) {
          if (prevY + r.len < puddleY && tier >= 1 && r.layer >= 1 && this.rng() < (tier === 2 ? 0.30 : 0.16)) {
            this.spawnRainSplash(tipX, puddleY, tier === 2 ? 3 : 2, 0.96);
            if (this.elapsed >= this.nextRainSplashAudioAt) {
              this.nextRainSplashAudioAt = this.elapsed + (tier === 2 ? 0.22 : 0.36) + this.rng() * 0.35;
              this.emitSoundEvent({
                effect: 'rain',
                type: 'splash',
                intensity: clamp(r.layer === 2 ? 0.92 : 0.55 + this.rng() * 0.25, 0.3, 1),
                xRatio: w > 0 ? clamp(tipX / w, 0, 1) : 0.5,
              });
            }
          }
          if (tipY - r.len > h + 8) hit = true;
        }

        if (hit || r.y - r.len > h + 8 || r.x < -34) {
          r.y = -r.len - this.rng() * (h * 0.18);
          r.x = this.rng() * (w + h * 0.24);
        }
      }

      // 2. Gravity-driven splash droplets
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

      // 3. Static glass condensation beads slowly accumulating moisture
      for (const b of this.glassBeads) {
        b.age += dt;
        if (b.r < b.maxR) b.r = Math.min(b.maxR, b.r + b.growthRate * dt);
      }

      // 4. Stick-slip sliding glass droplets with mass coalescence & trailing micro-bead deposition
      const spdScale = isPreview ? 0.66 : 1;
      for (const d of this.droplets) {
        if (d.sliding) {
          // Gravity overcoming surface tension pinning minus viscous film drag
          const netAccel = Math.max(0, (d.mass - 0.38) * 235) * spdScale;
          // Glass micro-roughness friction modulation creates authentic stop-start hesitations
          const rough = 0.68 + 0.48 * Math.sin(d.y * 0.052 + d.wobblePhase) * Math.cos(d.x * 0.031 + d.wobblePhase * 0.7);
          const dragK = 2.45 * clamp(rough, 0.45, 1.35);
          d.vy += (netAccel - d.vy * dragK) * dt;
          d.vy = clamp(d.vy, 0, 175 * spdScale);

          // Micro-roughness lateral meandering (non-periodic feel from two incommensurate spatial frequencies)
          const steer =
            Math.sin(d.y * 0.043 + d.wobblePhase) * 0.62 +
            Math.sin(d.y * 0.117 + d.x * 0.027 + d.wobblePhase * 1.7) * 0.38;
          const targetVx = steer * (11.5 + Math.min(12, d.vy * 0.10)) * spdScale;
          d.vx += (targetVx - d.vx) * Math.min(1, 5.2 * dt);

          const dx = d.vx * dt;
          const dy = d.vy * dt;
          d.x += dx;
          d.y += dy;
          const dist = Math.hypot(dx, dy);

          // Coalesce static glass micro-beads lying directly in the droplet's path -> mass surge!
          for (let bi = 0; bi < this.glassBeads.length; bi++) {
            const b = this.glassBeads[bi];
            if (b.age < 0.35) continue;
            const ddx = b.x - d.x;
            const ddy = b.y - d.y;
            const reach = d.r + b.r + 3.8;
            if (Math.abs(ddx) <= reach && ddy >= -d.r && ddy <= d.r * 2.4 + 5) {
              d.mass = Math.min(2.15, d.mass + b.r * 0.24);
              d.x += ddx * 0.22;
              d.vy = Math.min(180 * spdScale, d.vy + 14 * spdScale);
              // Respawn absorbed bead quietly elsewhere on the glass
              b.x = this.pickGlassX(w, isPreview);
              b.y = h * (0.04 + this.rng() * 0.90);
              b.r = (isPreview ? 0.75 : 0.9) + this.rng() * 0.65;
              b.age = 0;
            }
          }

          // Record wet trail polyline every ~7px of motion
          d.trailDistAcc += dist;
          if (d.trailDistAcc >= (isPreview ? 5.0 : 7.5)) {
            d.trailDistAcc = 0;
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

          // Shed detached trailing micro-beads along the wet path (signature real glass rain look)
          d.beadDistAcc += dist;
          if (d.beadDistAcc >= d.nextBeadDist && d.y > 4 && d.y < h - 4) {
            d.beadDistAcc = 0;
            d.nextBeadDist = (isPreview ? 11 : 16) + this.rng() * 18;
            const beadR = clamp(d.r * (0.26 + this.rng() * 0.16), 0.7, 1.65);
            this.spawnTrailBead(
              d.x + (this.rng() - 0.5) * 1.1,
              d.y - d.r * 0.85,
              beadR,
              d.alpha * (0.58 + this.rng() * 0.26),
            );
          }

          // Water film & shed beads gradually reduce runner mass until surface tension re-pins it
          d.mass -= (isPreview ? 0.0028 : 0.0019) * dy;
          d.r = (isPreview ? 2.1 : 2.9) * Math.cbrt(Math.max(0.32, d.mass));
          d.trailFade = 1;

          if (d.mass <= d.stopMass && d.vy < 32 * spdScale) {
            d.sliding = false;
            d.vx = 0;
            d.vy = 0;
            d.holdTimer = 1.6 + this.rng() * 4.0;
          }

          if (d.y > h + 16 || d.x < -16 || d.x > w + 16) {
            d.x = this.pickGlassX(w, isPreview);
            d.y = h * (0.02 + this.rng() * 0.34);
            d.vx = 0;
            d.vy = 0;
            d.mass = 0.52 + this.rng() * 0.34;
            d.r = (isPreview ? 2.1 : 2.9) * Math.cbrt(d.mass);
            d.sliding = false;
            d.holdTimer = 0.9 + this.rng() * 3.2;
            d.trailX[0] = d.x;
            d.trailY[0] = d.y;
            d.trailCount = 1;
            d.trailDistAcc = 0;
            d.beadDistAcc = 0;
            d.trailFade = 1;
          }
        } else {
          // Clinging: slowly gathers mist/raindrop impacts until mass overcomes surface tension
          d.mass += d.growthRate * dt;
          d.r = (isPreview ? 2.1 : 2.9) * Math.cbrt(Math.max(0.32, d.mass));
          d.holdTimer -= dt;
          d.trailFade = Math.max(0, d.trailFade - dt * 0.14);
          if (d.mass >= d.critMass || d.holdTimer <= 0) {
            d.mass = Math.max(d.mass, d.critMass + 0.08 + this.rng() * 0.24);
            d.r = (isPreview ? 2.1 : 2.9) * Math.cbrt(d.mass);
            d.sliding = true;
            d.vy = (14 + this.rng() * 18) * spdScale;
            d.trailFade = 1;
            if (d.trailCount <= 1 || d.trailFade < 0.15) {
              d.trailX[0] = d.x;
              d.trailY[0] = d.y;
              d.trailCount = 1;
            }
          }
        }
      }

      // 5. Age & evaporate detached trail micro-beads
      for (const tb of this.trailBeads) {
        if (!tb.active) continue;
        tb.age += dt;
        if (tb.age >= tb.duration) tb.active = false;
      }

      // 6. Occasional distant sheet lightning (natural rare intervals, double-flicker decay)
      const lt = this.lightning;
      if (lt.active) {
        lt.age += dt;
        if (lt.age >= lt.duration) {
          lt.active = false;
          lt.cooldown = isPreview
            ? 4.2 + this.rng() * 3.4
            : (tier === 2 ? 11.0 : tier === 1 ? 15.0 : 20.0) + this.rng() * 13.0;
        }
      } else {
        lt.cooldown -= dt;
        if (lt.cooldown <= 0) {
          this.triggerLightning(tier, isPreview);
        }
      }

      // 7. Bottom wet surface ripples
      this.nextRippleIn -= dt;
      const maxRipples = isPreview ? (tier === 2 ? 8 : 5) : (tier === 0 ? 8 : tier === 1 ? 11 : 14);
      if (this.nextRippleIn <= 0 && this.ripples.length < maxRipples) {
        this.ripples.push({
          x: w * (0.05 + this.rng() * 0.90),
          y: h - (isPreview ? 4 + this.rng() * 12 : 6 + this.rng() * 24),
          age: 0,
          duration: 1.0 + this.rng() * 0.65,
          maxRx: isPreview ? 11 + this.rng() * 9 : 20 + this.rng() * 18,
          alpha: 0.26 + this.rng() * 0.14,
          doubleRing: tier >= 1,
        });
        this.nextRippleIn = isPreview
          ? (tier === 2 ? 0.16 : 0.24) + this.rng() * 0.22
          : (tier === 0 ? 0.30 : tier === 1 ? 0.22 : 0.15) + this.rng() * 0.30;
      }
      for (let i = this.ripples.length - 1; i >= 0; i--) {
        const rp = this.ripples[i];
        rp.age += dt;
        if (rp.age >= rp.duration) this.ripples.splice(i, 1);
      }
      return;
    }

    if (this.config.effect === 'embers') {
      const t = this.elapsed;
      for (let i = 0; i < this.embers.length; i++) {
        const e = this.embers[i];
        const plume = this.sampleEmberPlume(e.x, e.y, t, isPreview);
        const targetVx = plume.vx * (e.layer === 0 ? 0.72 : e.layer === 1 ? 1.05 : 0.85);
        // Buoyancy weakens as ember cools; hot sparks rise briskly, cool ash slows & drifts
        const targetVy = -e.buoyancy * (0.24 + 0.76 * e.temp) + plume.vy * 0.45;
        const blend = clamp(e.drag * dt, 0, 0.85);
        e.vx += (targetVx - e.vx) * blend;
        e.vy += (targetVy - e.vy) * blend;
        e.x += e.vx * dt;
        e.y += e.vy * dt;
        e.temp -= e.coolingRate * dt;

        if (e.temp <= 0.02 || e.y < -24 || e.x < -36 || e.x > w + 36) {
          const next = this.createEmber(w, h, tier, isPreview, false);
          this.embers[i] = next;
          if (next.layer === 1 && t >= this.nextEmberAudioAt) {
            this.nextEmberAudioAt = t + (tier === 2 ? 0.45 : tier === 1 ? 0.75 : 1.15) + this.rng() * 1.4;
            this.emitSoundEvent({
              effect: 'embers',
              type: 'crackle',
              intensity: clamp(0.35 + this.rng() * 0.65, 0.3, 1),
              xRatio: w > 0 ? clamp(next.x / w, 0, 1) : 0.5,
            });
          }
        }
      }
      return;
    }

    if (this.config.effect === 'abyss') {
      const t = this.elapsed;
      for (const d of this.marineDust) {
        d.x += d.vx * dt;
        d.y += Math.sin(t * d.swellFreq + d.phase) * d.swellAmp * 0.28 * dt;
        if (d.x > w + 10) {
          d.x = -10;
          d.y = this.rng() * h;
        }
        if (d.y < -8) d.y = h + 8;
        else if (d.y > h + 8) d.y = -8;
      }

      for (const b of this.bubbles) {
        // Vortex-shedding lateral wake oscillation coupled with steady buoyant rise
        const wobbleVx = Math.cos(t * b.wobbleFreq + b.phase) * b.wobbleAmp;
        b.x += wobbleVx * dt;
        b.y -= b.vy * dt;
        if (b.y < -b.r * 3 - 8) {
          b.y = h + b.r * 2 + this.rng() * 24;
          b.x = this.pickGlassX(w, isPreview);
          if (t >= this.nextAbyssAudioAt) {
            this.nextAbyssAudioAt = t + (tier === 2 ? 1.4 : tier === 1 ? 2.1 : 3.0) + this.rng() * 2.4;
            this.emitSoundEvent({
              effect: 'abyss',
              type: 'bubble',
              intensity: clamp((b.r - 1.4) / 3.8, 0.28, 1),
              xRatio: w > 0 ? clamp(b.x / w, 0, 1) : 0.5,
            });
          }
        }
        if (b.x < -12) b.x = w + 12;
        else if (b.x > w + 12) b.x = -12;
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
      case 'rain':
        this.renderRain(ctx, pal, palStr, mult, tier);
        break;
      case 'embers':
        this.renderEmbers(ctx, pal, palStr, mult, tier);
        break;
      case 'abyss':
        this.renderAbyss(ctx, pal, palStr, mult, tier);
        break;
    }
    ctx.globalAlpha = 1;
  }

  private ensureStaticSkyCache(
    pal: ThemePalette,
    palStr: PaletteStrings,
    mult: number,
    tier: IntensityTier,
    bank: SpriteBank | null,
  ): HTMLCanvasElement | null {
    if (typeof document === 'undefined' || !bank) return null;
    const w = this.width;
    const h = this.height;
    const eff = this.config.effect;
    const key = `${eff}|${this.config.theme}|${this.config.intensity}|${this.config.variant}|${w}x${h}`;
    if (this.staticSkyCanvas && this.staticSkyKey === key) return this.staticSkyCanvas;

    const scale = this.config.variant === 'preview' ? 1 : 0.5;
    const cw = Math.max(1, Math.round(w * scale));
    const ch = Math.max(1, Math.round(h * scale));
    const c = this.staticSkyCanvas ?? document.createElement('canvas');
    c.width = cw;
    c.height = ch;
    const octx = c.getContext('2d');
    if (!octx) return null;
    octx.clearRect(0, 0, cw, ch);

    if (eff === 'meteors') {
      const washAlpha = Math.min(0.16, 0.058 * mult);
      const washR = Math.max(w, h) * 0.78 * scale;
      const washCx = w * 0.62 * scale;
      const washCy = -h * 0.16 * scale;
      if (bank.zenithWash) {
        octx.globalAlpha = washAlpha;
        octx.drawImage(bank.zenithWash, washCx - washR, washCy - washR, washR * 2, washR * 2);
      }
      if (tier >= 1 && bank.nebulaPrimary && bank.nebulaSecondary) {
        const nebA = tier === 2 ? 0.115 : 0.065;
        octx.globalAlpha = nebA;
        octx.drawImage(bank.nebulaPrimary, w * 0.34 * scale, -h * 0.14 * scale, w * 0.76 * scale, h * 0.62 * scale);
        octx.globalAlpha = nebA * 0.82;
        octx.drawImage(bank.nebulaSecondary, -w * 0.10 * scale, h * 0.30 * scale, w * 0.62 * scale, h * 0.58 * scale);
      }
      const starAlphaCap = tier === 2 ? 0.84 : tier === 1 ? 0.74 : 0.62;
      const useStarSprites = bank.starDot.length > 0;
      for (const s of this.stars) {
        if (!s.staticBaked) continue;
        const a = Math.min(starAlphaCap, s.baseAlpha * 0.78 * mult * s.atten);
        if (a <= 0.008) continue;
        octx.globalAlpha = a;
        if (useStarSprites) {
          const sprite = bank.starDot[s.colorIdx % bank.starDot.length];
          const size = s.r * 3.0 * scale;
          octx.drawImage(sprite, s.x * scale - size * 0.5, s.y * scale - size * 0.5, size, size);
        } else {
          octx.fillStyle = palStr.stars[s.colorIdx % palStr.stars.length];
          octx.beginPath();
          octx.arc(s.x * scale, s.y * scale, Math.max(0.5, s.r * scale), 0, Math.PI * 2);
          octx.fill();
        }
      }
    } else if (eff === 'snow') {
      // Soft fairy-tale warm streetlamp glow along non-reading margins (right upper & vivid bottom-right);
      // cold winter night sky depth stays in .ambient-frame CSS corners to avoid 8-bit dark-monitor banding.
      if (tier >= 1 && bank.snowWarmLampGlow) {
        const isPrev = this.config.variant === 'preview';
        const baseA = tier === 2 ? 0.068 : 0.042;
        const r1 = Math.max(w, h) * (isPrev ? 0.44 : 0.28) * scale;
        const lx1 = w * (isPrev ? 0.86 : 0.91) * scale;
        const ly1 = h * (isPrev ? 0.26 : 0.22) * scale;
        octx.globalAlpha = baseA;
        octx.drawImage(bank.snowWarmLampGlow, lx1 - r1, ly1 - r1, r1 * 2, r1 * 2);
        if (tier === 2) {
          const r2 = Math.max(w, h) * (isPrev ? 0.36 : 0.24) * scale;
          const lx2 = w * (isPrev ? 0.14 : 0.86) * scale;
          const ly2 = h * (isPrev ? 0.78 : 0.86) * scale;
          octx.globalAlpha = baseA * 0.82;
          octx.drawImage(bank.snowWarmLampGlow, lx2 - r2, ly2 - r2, r2 * 2, r2 * 2);
        }
      }
    } else if (eff === 'embers') {
      if (tier >= 1 && bank.emberHearthGlow) {
        const baseA = tier === 2 ? 0.12 : 0.065;
        const rw = w * 0.44 * scale;
        const rh = h * 0.28 * scale;
        octx.globalAlpha = baseA;
        octx.drawImage(bank.emberHearthGlow, w * 0.78 * scale - rw, h * 1.02 * scale - rh, rw * 2, rh * 1.8);
        octx.globalAlpha = baseA * 0.72;
        octx.drawImage(bank.emberHearthGlow, w * 0.16 * scale - rw * 0.8, h * 1.02 * scale - rh * 0.85, rw * 1.6, rh * 1.6);
      }
    }
    octx.globalAlpha = 1;
    void pal;
    this.staticSkyCanvas = c;
    this.staticSkyKey = key;
    return c;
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

    const staticSky = this.ensureStaticSkyCache(pal, palStr, mult, tier, bank);
    if (staticSky) {
      ctx.globalAlpha = 1;
      ctx.drawImage(staticSky, 0, 0, w, h);
    } else {
      const washAlpha = Math.min(0.16, 0.058 * mult);
      const washR = Math.max(w, h) * 0.78;
      const washCx = w * 0.62;
      const washCy = -h * 0.16;
      const wash = ctx.createRadialGradient(washCx, washCy, 0, washCx, washCy, washR);
      wash.addColorStop(0, rgba(pal.zenithGlow, washAlpha));
      wash.addColorStop(0.55, rgba(pal.zenithGlow, Math.min(0.06, 0.022 * mult)));
      wash.addColorStop(1, rgba(pal.zenithGlow, 0));
      ctx.fillStyle = wash;
      ctx.fillRect(0, 0, w, h);
    }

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

    const useStarSprites = !!(bank && bank.starDot.length > 0 && bank.starCross.length > 0);
    const starAlphaCap = tier === 2 ? 0.84 : tier === 1 ? 0.74 : 0.62;
    for (const s of this.stars) {
      if (staticSky && s.staticBaked) continue;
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
    const maxBand = this.config.variant === 'preview' ? 30 : 54;
    const grad = ctx.createLinearGradient(0, h - maxBand, 0, h);
    grad.addColorStop(0, rgba(pal.snowDriftTop, 0.56));
    grad.addColorStop(0.42, rgba(pal.snowDriftMid, 0.34));
    grad.addColorStop(1, rgba(pal.snowDriftShadow, 0.16));
    this.cachedSnowDriftGrad = grad;
    this.cachedSnowDriftCtx = ctx;
    this.cachedSnowDriftH = h;
    this.cachedSnowDriftTheme = this.config.theme;
    return grad;
  }

  private drawSnowDriftPaths(
    ctx: CanvasRenderingContext2D,
    pal: ThemePalette,
    palStr: PaletteStrings,
    tier: IntensityTier,
    w: number,
    h: number,
  ): void {
    const cols = this.snowDrift.length;
    const driftGrad = this.getSnowDriftGradient(ctx, pal, h);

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

    ctx.globalAlpha = tier === 2 ? 0.84 : 0.58;
    ctx.fillStyle = driftGrad;
    ctx.fill();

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
    ctx.globalAlpha = tier === 2 ? 0.48 : 0.32;
    ctx.strokeStyle = palStr.snowDriftRim;
    ctx.lineWidth = tier === 2 ? 1.25 : 0.95;
    ctx.stroke();
  }

  private ensureSnowDriftCache(
    pal: ThemePalette,
    palStr: PaletteStrings,
    tier: IntensityTier,
  ): { canvas: HTMLCanvasElement; bandH: number } | null {
    if (typeof document === 'undefined' || this.snowDrift.length <= 1) return null;
    const w = this.width;
    const bandH = Math.max(40, Math.min(120, Math.ceil(this.height * (this.config.variant === 'preview' ? 0.28 : 0.12)) + 16));
    const cacheKey = `${this.config.theme}|${this.config.intensity}|${this.config.variant}|${w}x${bandH}`;
    const needsRebuild =
      !this.snowDriftCanvas ||
      this.snowDriftCanvas.width !== w ||
      this.snowDriftCanvas.height !== bandH ||
      this.snowDriftCacheKey !== cacheKey;
    const throttleElapsed =
      this.snowDriftLastBake < 0 ||
      this.elapsed < this.snowDriftLastBake ||
      this.elapsed - this.snowDriftLastBake >= 0.25;
    if (!needsRebuild && (!this.snowDriftDirty || !throttleElapsed)) {
      return { canvas: this.snowDriftCanvas!, bandH: this.snowDriftBandH };
    }
    const c = this.snowDriftCanvas ?? document.createElement('canvas');
    if (c.width !== w || c.height !== bandH) {
      c.width = w;
      c.height = bandH;
    }
    const octx = c.getContext('2d');
    if (!octx) return null;
    octx.clearRect(0, 0, w, bandH);
    this.drawSnowDriftPaths(octx, pal, palStr, tier, w, bandH);
    octx.globalAlpha = 1;
    this.snowDriftCanvas = c;
    this.snowDriftBandH = bandH;
    this.snowDriftCacheKey = cacheKey;
    this.snowDriftDirty = false;
    this.snowDriftLastBake = this.elapsed;
    return { canvas: c, bandH };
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
    const isPreview = variant === 'preview';
    const bank = this.ensureSprites();
    const useSprites = !!(bank && bank.snowCrystal.length > 0 && bank.snowCrisp.length > 0);

    // 0. Fairy-tale warm streetlamp margin glow (baked offscreen -> zero per-frame gradient allocations)
    if (tier >= 1) {
      const staticSky = this.ensureStaticSkyCache(pal, palStr, mult, tier, bank);
      if (staticSky) {
        ctx.globalAlpha = 1;
        ctx.drawImage(staticSky, 0, 0, w, h);
      }
    }

    // 1. Falling aerodynamic crystalline snowflakes across 4 depth planes (ice dust -> fine crystals -> 3D tumbling snowflakes -> airy foreground hero dendrites)
    const alphaCap = tier === 2 ? 0.86 : tier === 1 ? 0.76 : 0.62;
    const nearAlphaCap = tier === 2 ? 0.52 : tier === 1 ? 0.44 : 0.34;
    const canFastTransform = typeof ctx.setTransform === 'function' && typeof ctx.getTransform === 'function';
    const baseMatrix = canFastTransform ? ctx.getTransform() : null;
    const sx = baseMatrix ? baseMatrix.a : 1;
    const sy = baseMatrix ? baseMatrix.d : 1;
    const tx0 = baseMatrix ? baseMatrix.e : 0;
    const ty0 = baseMatrix ? baseMatrix.f : 0;

    for (const f of this.snow) {
      const atten = focalAttenuation(f.x, f.y, w, h, variant);
      const warmth = tier >= 1 ? this.evalSnowWarmth(f.x, f.y, w, h, tier, isPreview) : 0;
      const cap = f.layer === 3 ? nearAlphaCap : alphaCap;
      const a = Math.min(cap, f.alpha * mult * atten * (1 + warmth * 0.22));
      if (a <= 0.008) continue;

      if (useSprites) {
        if (f.layer === 2) {
          const warmList = bank!.snowWarmCrystal;
          const stamp = warmth > 0.42 && warmList.length > 0
            ? warmList[f.shapeIdx % warmList.length]
            : bank!.snowCrystal[f.shapeIdx % bank!.snowCrystal.length];
          const size = f.r * 2.0;
          // Graceful 3D tumbling pitch squash (kept >= 0.60 so the 6 arms stay clearly legible) + ice-facet specular glint
          const pitchCos = Math.cos(f.tiltPhase);
          const squash = 0.60 + 0.40 * Math.abs(pitchCos);
          const glint = Math.pow(Math.max(0, Math.abs(pitchCos) - 0.82) / 0.18, 2) * (0.24 + warmth * 0.14);
          ctx.globalAlpha = Math.min(alphaCap + 0.12, a + glint);
          if (canFastTransform) {
            const cos = Math.cos(f.rot);
            const sin = Math.sin(f.rot);
            ctx.setTransform(cos * sx, sin * sy, -sin * squash * sx, cos * squash * sy, f.x * sx + tx0, f.y * sy + ty0);
            ctx.drawImage(stamp, -size * 0.5, -size * 0.5, size, size);
            ctx.setTransform(sx, 0, 0, sy, tx0, ty0);
          } else {
            ctx.save();
            ctx.translate(f.x, f.y);
            ctx.rotate(f.rot);
            ctx.drawImage(stamp, -size * 0.5, -size * 0.5 * squash, size, size * squash);
            ctx.restore();
          }
        } else if (f.layer === 3) {
          const warmNear = bank!.snowWarmNearCrystal;
          const nearList = bank!.snowNearCrystal.length > 0 ? bank!.snowNearCrystal : bank!.snowCrystal;
          const stamp = warmth > 0.44 && warmNear.length > 0
            ? warmNear[f.shapeIdx % warmNear.length]
            : nearList[f.shapeIdx % nearList.length];
          const size = f.r * 2.0;
          ctx.globalAlpha = a;
          if (canFastTransform) {
            const cos = Math.cos(f.rot);
            const sin = Math.sin(f.rot);
            ctx.setTransform(cos * sx, sin * sy, -sin * sx, cos * sy, f.x * sx + tx0, f.y * sy + ty0);
            ctx.drawImage(stamp, -size * 0.5, -size * 0.5, size, size);
            ctx.setTransform(sx, 0, 0, sy, tx0, ty0);
          } else {
            ctx.save();
            ctx.translate(f.x, f.y);
            ctx.rotate(f.rot);
            ctx.drawImage(stamp, -size * 0.5, -size * 0.5, size, size);
            ctx.restore();
          }
        } else if (f.layer === 1) {
          const warmList = bank!.snowWarmCrystal;
          const stamp = warmth > 0.46 && warmList.length > 0
            ? warmList[f.shapeIdx % warmList.length]
            : bank!.snowCrystal[f.shapeIdx % bank!.snowCrystal.length];
          const size = f.r * 2.0;
          ctx.globalAlpha = a;
          if (canFastTransform) {
            const cos = Math.cos(f.rot);
            const sin = Math.sin(f.rot);
            ctx.setTransform(cos * sx, sin * sy, -sin * sx, cos * sy, f.x * sx + tx0, f.y * sy + ty0);
            ctx.drawImage(stamp, -size * 0.5, -size * 0.5, size, size);
            ctx.setTransform(sx, 0, 0, sy, tx0, ty0);
          } else {
            ctx.drawImage(stamp, f.x - size * 0.5, f.y - size * 0.5, size, size);
          }
        } else {
          ctx.globalAlpha = a;
          const stamp = bank!.snowCrisp[f.colorIdx % bank!.snowCrisp.length];
          const size = f.r * 2.2;
          ctx.drawImage(stamp, f.x - size * 0.5, f.y - size * 0.5, size, size);
        }
      } else {
        ctx.globalAlpha = a;
        ctx.fillStyle = warmth > 0.38 ? palStr.snowWarmFlake : palStr.snow[f.colorIdx % palStr.snow.length];
        ctx.beginPath();
        ctx.arc(f.x, f.y, Math.min(f.r, 2.4), 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // 2. Cold-glass clinging & slowly melting snowflakes (crisp 6-fold crystal -> shrinking cold dew bead)
    for (const gs of this.glassSnow) {
      const p = clamp(gs.age / gs.duration, 0, 1);
      const atten = focalAttenuation(gs.x, gs.y, w, h, variant);
      if (p < gs.meltStart) {
        const appear = p < 0.10 ? p / 0.10 : 1;
        const a = gs.alpha * appear * atten;
        if (a <= 0.01) continue;
        ctx.globalAlpha = a;
        if (bank && bank.snowCrystal.length > 0) {
          const stamp = bank.snowCrystal[gs.colorIdx % bank.snowCrystal.length];
          const sz = gs.r * 2.0;
          if (canFastTransform) {
            const cos = Math.cos(gs.rot);
            const sin = Math.sin(gs.rot);
            ctx.setTransform(cos * sx, sin * sy, -sin * sx, cos * sy, gs.x * sx + tx0, gs.y * sy + ty0);
            ctx.drawImage(stamp, -sz * 0.5, -sz * 0.5, sz, sz);
            ctx.setTransform(sx, 0, 0, sy, tx0, ty0);
          } else {
            ctx.drawImage(stamp, gs.x - sz * 0.5, gs.y - sz * 0.5, sz, sz);
          }
        } else {
          ctx.fillStyle = palStr.snow[0];
          ctx.beginPath();
          ctx.arc(gs.x, gs.y, Math.min(gs.r * 0.4, 2.4), 0, Math.PI * 2);
          ctx.fill();
        }
      } else {
        const mp = clamp((p - gs.meltStart) / (1 - gs.meltStart), 0, 1);
        const fade = (1 - mp) * (1 - mp);
        const a = gs.alpha * 0.88 * fade * atten;
        if (a <= 0.01) continue;
        // Faint melting moisture streak behind the slipping crystal
        const trailLen = mp * gs.slipSpeed * gs.duration * 0.22;
        if (trailLen > 2) {
          ctx.globalAlpha = a * 0.32;
          ctx.strokeStyle = palStr.snowDriftRim;
          ctx.lineWidth = 0.85;
          ctx.beginPath();
          ctx.moveTo(gs.x, gs.y - trailLen);
          ctx.lineTo(gs.x, gs.y);
          ctx.stroke();
        }
        ctx.globalAlpha = a;
        if (bank?.rainMicroBead) {
          const sz = Math.min(6.5, gs.r * 0.65) * (1.2 - 0.45 * mp);
          ctx.drawImage(bank.rainMicroBead, gs.x - sz * 0.5, gs.y - sz * 0.55, sz, sz * 1.15);
        } else {
          ctx.fillStyle = palStr.snowDriftRim;
          ctx.beginPath();
          ctx.arc(gs.x, gs.y, Math.max(0.7, Math.min(2.2, gs.r * 0.24) * (1 - mp * 0.5)), 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }

    // 3. Delicate accumulated snow veil along UI window ledges / card roofs (draped white gauze)
    if (tier >= 1 && this.snowLedgeCaps.length > 0) {
      ctx.fillStyle = palStr.snowDriftFill;
      ctx.strokeStyle = palStr.snowDriftRim;
      ctx.lineWidth = 0.85;
      for (const cap of this.snowLedgeCaps) {
        const cols = cap.heights.length;
        if (cols < 2) continue;
        ctx.beginPath();
        ctx.moveTo(cap.left, cap.y + 0.5);
        const y0 = cap.y - cap.heights[0];
        ctx.lineTo(cap.left, y0);
        for (let i = 1; i < cols; i++) {
          const prevX = cap.left + (i - 1) * LEDGE_SNOW_BUCKET_PX;
          const prevY = cap.y - cap.heights[i - 1];
          const currX = Math.min(cap.right, cap.left + i * LEDGE_SNOW_BUCKET_PX);
          const currY = cap.y - cap.heights[i];
          ctx.quadraticCurveTo(prevX, prevY, (prevX + currX) * 0.5, (prevY + currY) * 0.5);
        }
        ctx.lineTo(cap.right, cap.y - cap.heights[cols - 1]);
        ctx.lineTo(cap.right, cap.y + 0.5);
        ctx.closePath();
        ctx.globalAlpha = tier === 2 ? 0.34 : 0.22;
        ctx.fill();
        ctx.globalAlpha = tier === 2 ? 0.44 : 0.28;
        ctx.stroke();
      }
    }

    // 4. Freshly landed snowflakes resting & softly melting along UI ledges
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

    // 5. Falling ledge snow clumps & powdery shatter puffs
    const fluffSprite = bank?.snowSoft[0] ?? null;
    for (const c of this.snowClumps) {
      if (!c.active) continue;
      const p = clamp(c.age / c.duration, 0, 1);
      const fade = p < 0.7 ? 1 : (1 - p) / 0.3;
      const a = c.alpha * fade;
      if (a <= 0.01) continue;
      ctx.globalAlpha = a;
      if (fluffSprite) {
        const sz = c.r * 2.4;
        ctx.drawImage(fluffSprite, c.x - sz * 0.5, c.y - sz * 0.5, sz, sz);
      } else {
        ctx.fillStyle = palStr.snowDriftRim;
        ctx.beginPath();
        ctx.arc(c.x, c.y, c.r, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    for (const p of this.snowPuffs) {
      if (!p.active) continue;
      const life = 1 - p.age / p.duration;
      const a = p.alpha * life * life;
      if (a <= 0.01) continue;
      ctx.globalAlpha = a;
      if (bank?.snowCrisp[0]) {
        const sz = p.r * 2.4;
        ctx.drawImage(bank.snowCrisp[0], p.x - sz * 0.5, p.y - sz * 0.5, sz, sz);
      } else {
        ctx.fillStyle = palStr.snow[0];
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // 6. Vivid-tier palm-melt ice halo on resting pointer
    for (const mr of this.snowMeltRipples) {
      if (!mr.active) continue;
      const p = clamp(mr.age / mr.duration, 0, 1);
      const ease = 1 - (1 - p) * (1 - p);
      const rad = 4 + mr.maxR * ease;
      const a = mr.alpha * (1 - p) * (1 - p * 0.35);
      if (a <= 0.008) continue;
      ctx.globalAlpha = a;
      if (bank?.snowMeltHalo) {
        ctx.drawImage(bank.snowMeltHalo, mr.x - rad, mr.y - rad, rad * 2, rad * 2);
      } else {
        ctx.strokeStyle = palStr.snowDriftRim;
        ctx.lineWidth = 0.9;
        ctx.beginPath();
        ctx.arc(mr.x, mr.y, rad, 0, Math.PI * 2);
        ctx.stroke();
      }
    }

    // 7. Soft moonlit layered snowdrifts along the bottom sill
    if (this.snowDrift.length > 1) {
      const cachedDrift = this.ensureSnowDriftCache(pal, palStr, tier);
      if (cachedDrift) {
        ctx.globalAlpha = 1;
        ctx.drawImage(cachedDrift.canvas, 0, h - cachedDrift.bandH, w, cachedDrift.bandH);
      } else {
        this.drawSnowDriftPaths(ctx, pal, palStr, tier, w, h);
      }
    }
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
    const slope = -0.16 + Math.sin(this.elapsed * 0.26) * 0.022;
    const bank = this.ensureSprites();
    const useRainSprites = !!(bank?.rainFar && bank?.rainNear);

    // 0. Distant sheet lightning atmospheric illumination (soft storm sky wash + rare high-sky filament)
    let flash = 0;
    const lt = this.lightning;
    if (lt.active) {
      flash = evalLightningEnvelope(clamp(lt.age / lt.duration, 0, 1), lt.dual) * lt.peak;
      if (flash > 0.005) {
        const lx = lt.xRatio * w;
        const ly = -h * 0.06;
        const glowR = Math.max(w, h) * 0.82;
        if (bank?.rainLightningGlow) {
          ctx.globalAlpha = flash;
          ctx.drawImage(bank.rainLightningGlow, lx - glowR, ly - glowR * 0.55, glowR * 2, glowR * 1.45);
          // Subtle horizon bounce along lower edge during peak flash
          ctx.globalAlpha = flash * 0.34;
          ctx.drawImage(bank.rainLightningGlow, lx - glowR * 0.85, h - glowR * 0.35, glowR * 1.7, glowR * 0.72);
        } else {
          ctx.globalAlpha = flash * 0.32;
          ctx.fillStyle = palStr.rainLightning;
          ctx.fillRect(0, 0, w, h * 0.45);
        }

        // Restrained distant cloud-edge lightning vein (upper sky only, softened in reading center)
        if (lt.hasBolt && lt.boltCount >= 2) {
          const boltAtten = focalAttenuation(lt.boltX[0], h * 0.16, w, h, variant);
          const boltA = Math.min(0.28, flash * 1.15 * boltAtten);
          if (boltA > 0.015) {
            ctx.strokeStyle = palStr.rainLightning;
            ctx.lineCap = 'round';
            ctx.lineJoin = 'round';
            ctx.globalAlpha = boltA * 0.35;
            ctx.lineWidth = 4.2;
            ctx.beginPath();
            ctx.moveTo(lt.boltX[0], lt.boltY[0]);
            for (let i = 1; i < lt.boltCount; i++) ctx.lineTo(lt.boltX[i], lt.boltY[i]);
            ctx.stroke();

            ctx.globalAlpha = boltA;
            ctx.lineWidth = 1.15;
            ctx.beginPath();
            ctx.moveTo(lt.boltX[0], lt.boltY[0]);
            for (let i = 1; i < lt.boltCount; i++) ctx.lineTo(lt.boltX[i], lt.boltY[i]);
            ctx.stroke();
          }
        }
      }
    }
    const lightBoost = 1 + flash * 1.9;

    // 1. Wet reflective puddle sheen along the bottom ground plane on medium/high tiers
    if (tier >= 1) {
      const puddleH = variant === 'preview' ? 16 : tier === 2 ? 32 : 20;
      if (bank?.rainPuddleSheen) {
        ctx.globalAlpha = Math.min(0.85, (tier === 2 ? 0.62 : 0.34) * lightBoost);
        ctx.drawImage(bank.rainPuddleSheen, 0, h - puddleH, w, puddleH);
      } else {
        ctx.globalAlpha = tier === 2 ? 0.20 : 0.11;
        ctx.fillStyle = palStr.rainPuddle;
        ctx.fillRect(0, h - puddleH, w, puddleH);
      }
    }

    // 2. Three-layer crisp angled falling rain streaks
    const streakCap = Math.min(0.76, (tier === 2 ? 0.56 : tier === 1 ? 0.48 : 0.38) * lightBoost);
    if (useRainSprites) {
      const spriteFar = bank!.rainFar!;
      const spriteNear = bank!.rainNear!;
      const spriteHero = bank!.rainHero ?? spriteNear;
      for (const r of this.rain) {
        if (r.y > h + 6 || r.y + r.len < -6 || r.x < -12 || r.x + r.len * slope > w + 12) continue;
        const atten = focalAttenuation(r.x, r.y, w, h, variant);
        const a = Math.min(streakCap, r.alpha * mult * atten * lightBoost);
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
        const a = Math.min(streakCap, r.alpha * mult * atten * lightBoost);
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

    // 3. Upward micro-splashes bouncing off UI card ledges & bottom puddle surface
    ctx.fillStyle = palStr.rainHighlight;
    const splashAlphas = [0.22, 0.46, 0.72];
    for (let b = 0; b < 3; b++) {
      let hasAny = false;
      for (const sp of this.splashes) {
        if (!sp.active) continue;
        const life = 1 - sp.age / sp.duration;
        const a = sp.alpha * life;
        if (a <= 0.01) continue;
        const bucket = a < 0.34 ? 0 : a < 0.62 ? 1 : 2;
        if (bucket !== b) continue;
        if (!hasAny) {
          ctx.globalAlpha = splashAlphas[b];
          ctx.beginPath();
          hasAny = true;
        }
        ctx.moveTo(sp.x + sp.size, sp.y);
        ctx.arc(sp.x, sp.y, sp.size, 0, Math.PI * 2);
      }
      if (hasAny) ctx.fill();
    }

    // 4. Static glass condensation micro-beads & detached trailing micro-beads
    const beadSprite = bank?.rainMicroBead ?? null;
    const beadTierScale = tier === 2 ? 1.0 : tier === 1 ? 0.80 : 0.58;
    for (const b of this.glassBeads) {
      const fadeIn = clamp(b.age / 0.65, 0, 1);
      const atten = focalAttenuation(b.x, b.y, w, h, variant);
      const a = Math.min(0.68, b.alpha * fadeIn * beadTierScale * atten * lightBoost);
      if (a <= 0.012) continue;
      ctx.globalAlpha = a;
      if (beadSprite) {
        const dw = b.r * 2.6;
        const dh = b.r * 3.0;
        ctx.drawImage(beadSprite, b.x - dw * 0.5, b.y - dh * 0.52, dw, dh);
      } else {
        ctx.fillStyle = palStr.rainHighlight;
        ctx.beginPath();
        ctx.arc(b.x, b.y, b.r * 0.72, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    for (const tb of this.trailBeads) {
      if (!tb.active) continue;
      const p = clamp(tb.age / tb.duration, 0, 1);
      const env = p > 0.62 ? (1 - p) / 0.38 : 1;
      const atten = focalAttenuation(tb.x, tb.y, w, h, variant);
      const a = Math.min(0.74, tb.alpha * env * beadTierScale * atten * lightBoost);
      if (a <= 0.012) continue;
      ctx.globalAlpha = a;
      if (beadSprite) {
        const dw = tb.r * 2.55;
        const dh = tb.r * 2.95;
        ctx.drawImage(beadSprite, tb.x - dw * 0.5, tb.y - dh * 0.52, dw, dh);
      } else {
        ctx.fillStyle = palStr.rainHighlight;
        ctx.beginPath();
        ctx.arc(tb.x, tb.y, tb.r * 0.68, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // 5. Stick-slip sliding glass raindrops + tapered vertical wet tracks
    if (this.droplets.length > 0) {
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.strokeStyle = palStr.rainHighlight;
      const dropScale = tier === 2 ? 1.08 : tier === 1 ? 0.86 : 0.62;
      for (const d of this.droplets) {
        const atten = focalAttenuation(d.x, d.y, w, h, variant);
        const da = Math.min(0.84, d.alpha * dropScale * atten * lightBoost);
        if (da <= 0.012) continue;

        // Tapered translucent wet track behind the sliding drop (split into upper faint tail + lower wetter neck)
        if (d.trailCount > 1 && d.trailFade > 0.04) {
          const mid = Math.floor(d.trailCount * 0.5);
          if (mid >= 1) {
            ctx.globalAlpha = da * 0.16 * d.trailFade;
            ctx.lineWidth = Math.max(0.8, d.r * 0.25);
            ctx.beginPath();
            ctx.moveTo(d.trailX[0], d.trailY[0]);
            for (let k = 1; k <= mid; k++) ctx.lineTo(d.trailX[k], d.trailY[k]);
            ctx.stroke();
          }
          ctx.globalAlpha = da * 0.32 * d.trailFade;
          ctx.lineWidth = Math.max(1.05, d.r * 0.38);
          ctx.beginPath();
          ctx.moveTo(d.trailX[mid], d.trailY[mid]);
          for (let k = mid + 1; k < d.trailCount; k++) ctx.lineTo(d.trailX[k], d.trailY[k]);
          ctx.lineTo(d.x, d.y - d.r * 0.65);
          ctx.stroke();
        }

        if (bank?.rainDroplet) {
          ctx.globalAlpha = da;
          const stretch = d.sliding ? 1 + Math.min(0.26, d.vy * 0.0022) : 1;
          const dw = d.r * 2.65;
          const dh = d.r * 3.55 * stretch;
          ctx.drawImage(bank.rainDroplet, d.x - dw * 0.5, d.y - dh * 0.62, dw, dh);
        } else {
          ctx.globalAlpha = da;
          ctx.fillStyle = palStr.rainHighlight;
          ctx.beginPath();
          ctx.arc(d.x, d.y, d.r * 0.72, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }

    // 6. Perspective elliptical water ripples across the bottom wet surface
    if (this.ripples.length > 0) {
      ctx.strokeStyle = palStr.rainRipple;
      ctx.lineWidth = 0.95;
      const rippleCap = tier === 2 ? 0.50 : tier === 1 ? 0.40 : 0.32;
      for (const rp of this.ripples) {
        const p = clamp(rp.age / rp.duration, 0, 1);
        const ease = 1 - (1 - p) * (1 - p);
        const rx = 3 + rp.maxRx * ease;
        const ry = rx * 0.26;
        const a = Math.min(rippleCap, rp.alpha * 0.85 * (1 - p) * mult);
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
          ctx.globalAlpha = a * 0.58;
          ctx.beginPath();
          ctx.ellipse(rp.x, rp.y, rx2, ry2, 0, 0, Math.PI * 2);
          ctx.stroke();
        }
      }
    }
    void pal;
  }

  private renderEmbers(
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

    // 1. Subtle bottom hearth warmth wash (cached offscreen static layer, zero per-frame gradient churn)
    if (tier >= 1) {
      const staticSky = this.ensureStaticSkyCache(pal, palStr, mult, tier, bank);
      if (staticSky) {
        const breathe = 0.88 + 0.12 * Math.sin(t * 0.85);
        ctx.globalAlpha = breathe;
        ctx.drawImage(staticSky, 0, 0, w, h);
      }
    }

    // 2. Convective embers cooling from incandescent white-gold -> amber -> ember-red -> crimson ash
    const useSprites = !!(bank && bank.emberGlow.length >= 4);
    const alphaCap = tier === 2 ? 0.88 : tier === 1 ? 0.78 : 0.66;
    const canFastTransform = typeof ctx.setTransform === 'function' && typeof ctx.getTransform === 'function';
    const baseMatrix = canFastTransform ? ctx.getTransform() : null;
    const sx = baseMatrix ? baseMatrix.a : 1;
    const sy = baseMatrix ? baseMatrix.d : 1;
    const tx0 = baseMatrix ? baseMatrix.e : 0;
    const ty0 = baseMatrix ? baseMatrix.f : 0;

    for (const e of this.embers) {
      const flicker = 0.74 + 0.26 * Math.sin(t * e.flickerFreq + e.flickerPhase);
      // Smooth cool-out fade when temp < 0.26
      const coolFade = e.temp < 0.26 ? clamp(e.temp / 0.26, 0, 1) : 1;
      const atten = focalAttenuation(e.x, e.y, w, h, variant);
      const a = Math.min(alphaCap, e.alpha * flicker * coolFade * (0.72 + 0.28 * mult * 0.55) * atten);
      if (a <= 0.012) continue;

      const stageIdx = e.temp > 0.72 ? 0 : e.temp > 0.44 ? 1 : e.temp > 0.22 ? 2 : 3;

      // Velocity-aligned short incandescent streak for fast hot mid-layer sparks
      if (e.layer === 1 && e.temp > 0.48 && bank?.emberStreak) {
        const spd = Math.hypot(e.vx, e.vy);
        if (spd > 18) {
          const streakLen = clamp(spd * 0.22, 6, 18) * (variant === 'preview' ? 0.72 : 1);
          const streakH = Math.max(2.6, e.size * 1.65);
          const ang = Math.atan2(e.vy, e.vx);
          ctx.globalAlpha = a * 0.62;
          if (canFastTransform) {
            const cos = Math.cos(ang);
            const sin = Math.sin(ang);
            ctx.setTransform(cos * sx, sin * sy, -sin * sx, cos * sy, e.x * sx + tx0, e.y * sy + ty0);
            ctx.drawImage(bank.emberStreak, -streakLen, -streakH * 0.5, streakLen, streakH);
            ctx.setTransform(sx, 0, 0, sy, tx0, ty0);
          } else {
            ctx.save();
            ctx.translate(e.x, e.y);
            ctx.rotate(ang);
            ctx.drawImage(bank.emberStreak, -streakLen, -streakH * 0.5, streakLen, streakH);
            ctx.restore();
          }
        }
      }

      ctx.globalAlpha = a;
      if (useSprites) {
        const stamp = bank!.emberGlow[stageIdx];
        const glowMul = e.layer === 2 ? 5.2 : e.layer === 1 ? 4.4 : 3.4;
        const sz = e.size * glowMul * (0.85 + 0.15 * flicker);
        ctx.drawImage(stamp, e.x - sz * 0.5, e.y - sz * 0.5, sz, sz);
      } else {
        ctx.fillStyle = palStr.emberStages[stageIdx];
        ctx.beginPath();
        ctx.arc(e.x, e.y, e.size, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    void pal;
  }

  private renderAbyss(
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
    const scale = pal.abyssScale;

    // 1. Upper refractive water-surface caustic light shafts (soft diagonal shafts swaying gently)
    const canFastTransform = typeof ctx.setTransform === 'function' && typeof ctx.getTransform === 'function';
    const baseMatrix = canFastTransform ? ctx.getTransform() : null;
    const sx = baseMatrix ? baseMatrix.a : 1;
    const sy = baseMatrix ? baseMatrix.d : 1;
    const tx0 = baseMatrix ? baseMatrix.e : 0;
    const ty0 = baseMatrix ? baseMatrix.f : 0;

    const causticCap = tier === 2 ? 0.25 : tier === 1 ? 0.18 : 0.12;
    for (const c of this.caustics) {
      const shimmer = 0.60 + 0.40 * Math.sin(t * c.pulseSpeed + c.phase);
      const a = Math.min(causticCap, c.alpha * 1.15 * scale * mult * shimmer);
      if (a <= 0.006) continue;
      const cx = (c.xRatio + Math.sin(t * c.swaySpeed + c.phase) * c.swayAmp) * w;
      const rw = c.widthRatio * w;
      const rh = c.heightRatio * h;
      const ray = bank && bank.abyssRay.length > 0 ? bank.abyssRay[c.colorIdx % bank.abyssRay.length] : null;
      if (ray) {
        ctx.globalAlpha = a;
        if (canFastTransform) {
          const cos = Math.cos(c.angle);
          const sin = Math.sin(c.angle);
          ctx.setTransform(cos * sx, sin * sy, -sin * sx, cos * sy, cx * sx + tx0, -10 * sy + ty0);
          ctx.drawImage(ray, -rw * 0.5, 0, rw, rh);
          ctx.setTransform(sx, 0, 0, sy, tx0, ty0);
        } else {
          ctx.save();
          ctx.translate(cx, -10);
          ctx.rotate(c.angle);
          ctx.drawImage(ray, -rw * 0.5, 0, rw, rh);
          ctx.restore();
        }
      } else {
        ctx.globalAlpha = a * 0.6;
        ctx.fillStyle = palStr.abyssDust;
        ctx.fillRect(cx - rw * 0.3, 0, rw * 0.6, rh * 0.5);
      }
    }

    // Subtle upper water-surface caustic ripples on vivid tier
    if (tier === 2 && bank && bank.abyssGlow.length > 0) {
      for (let i = 0; i < 3; i++) {
        const glow = bank.abyssGlow[i % bank.abyssGlow.length];
        const gx = w * (0.20 + i * 0.30 + Math.sin(t * 0.22 + i * 1.7) * 0.06);
        const gw = w * 0.32;
        const gh = h * 0.14;
        ctx.globalAlpha = (0.09 + 0.04 * Math.sin(t * 0.45 + i)) * scale;
        ctx.drawImage(glow, gx - gw * 0.5, -gh * 0.35, gw, gh);
      }
    }

    // 2. Sparse deep-sea marine snow drifting in slow laminar currents
    const dustSprite = bank?.abyssDust ?? null;
    const dustCap = tier === 2 ? 0.42 : tier === 1 ? 0.34 : 0.26;
    for (const d of this.marineDust) {
      const atten = focalAttenuation(d.x, d.y, w, h, variant);
      const breathe = 0.72 + 0.28 * Math.sin(t * 0.65 + d.phase);
      const a = Math.min(dustCap, d.alpha * breathe * (0.7 + 0.3 * mult * 0.5) * atten);
      if (a <= 0.01) continue;
      ctx.globalAlpha = a;
      if (dustSprite) {
        const sz = d.r * 3.0;
        ctx.drawImage(dustSprite, d.x - sz * 0.5, d.y - sz * 0.5, sz, sz);
      } else {
        ctx.fillStyle = palStr.abyssDust;
        ctx.beginPath();
        ctx.arc(d.x, d.y, d.r, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // 3. Buoyant translucent micro-bubbles wobbling gently upward
    const bubbleSprite = bank?.abyssBubble ?? null;
    const bubbleCap = tier === 2 ? 0.64 : tier === 1 ? 0.52 : 0.40;
    for (const b of this.bubbles) {
      const atten = focalAttenuation(b.x, b.y, w, h, variant);
      const a = Math.min(bubbleCap, b.alpha * (0.75 + 0.25 * mult * 0.5) * atten);
      if (a <= 0.012) continue;
      ctx.globalAlpha = a;
      if (bubbleSprite) {
        const sz = b.r * 2.55;
        ctx.drawImage(bubbleSprite, b.x - sz * 0.5, b.y - sz * 0.5, sz, sz);
      } else {
        ctx.strokeStyle = palStr.abyssBubble;
        ctx.lineWidth = 0.9;
        ctx.beginPath();
        ctx.arc(b.x, b.y, b.r, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
  }
}
