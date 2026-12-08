import { useSyncExternalStore } from 'react';
import type { BackdropEffect, BackdropIntensity } from './backdrop.ts';
import type { BackdropSoundEvent, SnowSoundEvent } from './backdropEngine.ts';

// Unified procedural Web Audio soundscapes for all 5 active ambience presets (zero external audio files, muted by default).
// Each preset is acoustically sculpted to keep coding midrange calm and fatigue-free, crossfades smoothly on preset change,
// links to live BackdropEngine physics events, and suspends its AudioContext when muted, hidden, or switched to "none".

export type ActiveBackdropEffect = Exclude<BackdropEffect, 'none'>;

export interface BackdropAudioMeta {
  label: string;
  desc: string;
  tooltip: string;
}

export const BACKDROP_AUDIO_META: Record<ActiveBackdropEffect, BackdropAudioMeta> = {
  rain: {
    label: '雨夜听雨',
    desc: '细密窗雨滴落、柔和雨幕声，并与远方闪电触发的轻柔闷雷实时联动',
    tooltip: '开启/关闭雨夜窗雨与远方闷雷声景（纯本地合成）',
  },
  snow: {
    label: '冬夜听雪',
    desc: '落雪簌簌、极静低频远风，并与阵风及窗檐雪团跌落实时联动',
    tooltip: '开启/关闭冬夜落雪白噪与雪团跌落轻响（纯本地合成）',
  },
  embers: {
    label: '炉火微响',
    desc: '温暖壁炉低频暖流烘鸣与零星木柴噼啪细响，营造深夜暖炉沉浸感',
    tooltip: '开启/关闭壁炉暖流与木柴噼啪声景（纯本地合成）',
  },
  abyss: {
    label: '深海潜流',
    desc: '温润水下低频洋流涌动、远波呼吸与浮力微气泡轻响',
    tooltip: '开启/关闭深海潜流与微气泡声景（纯本地合成）',
  },
  meteors: {
    label: '静夜星风',
    desc: '旷远夜空微风与极静深空余韵，流星划过时伴随轻柔空灵微鸣',
    tooltip: '开启/关闭静夜微风与流星划空微鸣声景（纯本地合成）',
  },
};

export function audioMetaOf(effect: BackdropEffect): BackdropAudioMeta | null {
  if (effect === 'none') return null;
  return BACKDROP_AUDIO_META[effect];
}

const AUDIO_ENABLED_KEY = 'wb.backdropAudio';
const AUDIO_VOLUME_KEY = 'wb.backdropAudioVolume';

export const DEFAULT_BACKDROP_AUDIO_ENABLED = false;
export const DEFAULT_BACKDROP_AUDIO_VOLUME = 0.38;

const listeners = new Set<() => void>();

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function readStoredEnabled(): boolean {
  try {
    return localStorage.getItem(AUDIO_ENABLED_KEY) === '1';
  } catch {
    return DEFAULT_BACKDROP_AUDIO_ENABLED;
  }
}

export function parseBackdropAudioVolume(raw: string | null | undefined): number {
  if (raw === null || raw === undefined || raw.trim() === '') return DEFAULT_BACKDROP_AUDIO_VOLUME;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? clamp(parsed, 0.05, 1) : DEFAULT_BACKDROP_AUDIO_VOLUME;
}

function readStoredVolume(): number {
  try {
    return parseBackdropAudioVolume(localStorage.getItem(AUDIO_VOLUME_KEY));
  } catch {
    return DEFAULT_BACKDROP_AUDIO_VOLUME;
  }
}

let audioEnabled = readStoredEnabled();
let audioVolume = readStoredVolume();

function emit(): void {
  for (const fn of listeners) fn();
}

export function getBackdropAudioEnabled(): boolean {
  return audioEnabled;
}

export function getBackdropAudioVolume(): number {
  return audioVolume;
}

export function setBackdropAudioEnabled(next: boolean): void {
  const val = Boolean(next);
  if (val === audioEnabled) return;
  audioEnabled = val;
  try {
    localStorage.setItem(AUDIO_ENABLED_KEY, val ? '1' : '0');
  } catch {
    // ignore storage errors
  }
  emit();
}

export function setBackdropAudioVolume(next: number): void {
  const val = clamp(Number.isFinite(next) ? next : DEFAULT_BACKDROP_AUDIO_VOLUME, 0.05, 1);
  if (Math.abs(val - audioVolume) < 0.002) return;
  audioVolume = val;
  try {
    localStorage.setItem(AUDIO_VOLUME_KEY, val.toFixed(2));
  } catch {
    // ignore storage errors
  }
  ambientSoundscape.setVolume(val);
  emit();
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function useBackdropAudioEnabled(): boolean {
  return useSyncExternalStore(subscribe, getBackdropAudioEnabled, getBackdropAudioEnabled);
}

export function useBackdropAudioVolume(): number {
  return useSyncExternalStore(subscribe, getBackdropAudioVolume, getBackdropAudioVolume);
}

type AudioContextCtor = new () => AudioContext;

function resolveAudioContextCtor(): AudioContextCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { AudioContext?: AudioContextCtor; webkitAudioContext?: AudioContextCtor };
  return w.AudioContext ?? w.webkitAudioContext ?? null;
}

// Applies a short linear crossfade across the loop wrap boundary so seamless looping buffers never click.
function applyLoopCrossfade(samples: Float32Array, rawTail: Float32Array): void {
  const fadeLen = Math.min(rawTail.length, Math.floor(samples.length * 0.25));
  if (fadeLen <= 1) return;
  for (let i = 0; i < fadeLen; i++) {
    const t = i / (fadeLen - 1);
    samples[i] = samples[i] * t + rawTail[i] * (1 - t);
  }
}

interface SharedBuffers {
  pink: AudioBuffer;
  brown: AudioBuffer;
  granular: AudioBuffer;
  impulse: AudioBuffer;
}

interface ActiveBed {
  effect: ActiveBackdropEffect;
  bus: GainNode;
  sources: AudioScheduledSourceNode[];
  nodes: AudioNode[];
  windFilter?: BiquadFilterNode;
  windGain?: GainNode;
  pulseTimer: ReturnType<typeof setTimeout> | null;
  eventTimers: Set<ReturnType<typeof setTimeout>>;
  retired: boolean;
}

const METEOR_SHIMMER_HZ = [587.33, 659.25, 880.0, 987.77, 1174.66] as const;

export class AmbientSoundscape {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private buffers: SharedBuffers | null = null;
  private activeBed: ActiveBed | null = null;
  private retiringBeds = new Set<ActiveBed>();
  private running = false;
  private activeEffect: ActiveBackdropEffect | null = null;
  private intensity: BackdropIntensity = 'balanced';
  private intensityScale = 0.96;
  private volume = audioVolume;
  private suspendTimer: ReturnType<typeof setTimeout> | null = null;
  private suspending = false;
  private pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  private unlockBound = false;

  private requestResume(ctxRef: AudioContext): void {
    this.bindUnlock();
    void ctxRef.resume().then(() => {
      if (this.ctx !== ctxRef) return;
      if (!this.running) {
        this.unbindUnlock();
        this.requestSuspend(ctxRef);
        return;
      }
      if (ctxRef.state === 'running' && !this.suspending) {
        this.unbindUnlock();
      }
    }).catch(() => {});
  }

  private requestSuspend(ctxRef: AudioContext): void {
    if (this.suspending || this.ctx !== ctxRef || ctxRef.state !== 'running') return;
    this.suspending = true;
    void ctxRef.suspend().then(() => {
      this.suspending = false;
      if (this.running && this.ctx === ctxRef && ctxRef.state === 'suspended') {
        this.requestResume(ctxRef);
      }
    }).catch(() => {
      this.suspending = false;
    });
  }

  private readonly onUserUnlock = (): void => {
    if (!this.running || !this.ctx) {
      this.unbindUnlock();
      return;
    }
    if (this.ctx.state === 'running' && !this.suspending) {
      this.unbindUnlock();
      return;
    }
    if (this.ctx.state === 'suspended') {
      this.requestResume(this.ctx);
    }
  };

  private bindUnlock(): void {
    if (this.unlockBound || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    this.unlockBound = true;
    window.addEventListener('pointerdown', this.onUserUnlock, { passive: true, capture: true });
    window.addEventListener('pointerup', this.onUserUnlock, { passive: true, capture: true });
    window.addEventListener('click', this.onUserUnlock, { passive: true, capture: true });
    window.addEventListener('keydown', this.onUserUnlock, { passive: true, capture: true });
  }

  private unbindUnlock(): void {
    if (!this.unlockBound || typeof window === 'undefined' || typeof window.removeEventListener !== 'function') return;
    this.unlockBound = false;
    window.removeEventListener('pointerdown', this.onUserUnlock, true);
    window.removeEventListener('pointerup', this.onUserUnlock, true);
    window.removeEventListener('click', this.onUserUnlock, true);
    window.removeEventListener('keydown', this.onUserUnlock, true);
  }

  private scheduleTimer(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
    const id = globalThis.setTimeout(() => {
      this.pendingTimers.delete(id);
      fn();
    }, ms);
    this.pendingTimers.add(id);
    return id;
  }

  private scheduleBedTimer(bed: ActiveBed, fn: () => void, ms: number): ReturnType<typeof setTimeout> {
    const id = globalThis.setTimeout(() => {
      this.pendingTimers.delete(id);
      bed.eventTimers.delete(id);
      fn();
    }, ms);
    this.pendingTimers.add(id);
    bed.eventTimers.add(id);
    return id;
  }

  private cancelBedEventTimers(bed: ActiveBed): void {
    for (const id of bed.eventTimers) {
      this.pendingTimers.delete(id);
      globalThis.clearTimeout(id);
    }
    bed.eventTimers.clear();
  }

  private cancelTimer(id: ReturnType<typeof setTimeout> | null): void {
    if (!id) return;
    this.pendingTimers.delete(id);
    globalThis.clearTimeout(id);
  }

  private clearAllPendingTimers(): void {
    for (const id of this.pendingTimers) globalThis.clearTimeout(id);
    this.pendingTimers.clear();
  }

  private ensureContext(): boolean {
    if (this.ctx && this.masterGain && this.buffers) return true;
    const Ctor = resolveAudioContextCtor();
    if (!Ctor) return false;
    try {
      const ctx = new Ctor();
      const sr = ctx.sampleRate || 44100;
      const fadeLen = Math.min(4096, Math.max(64, Math.floor(sr * 0.08)));

      // 1. Seamless 4s pink noise buffer (Paul Kellet 7-pole approximation)
      const pinkLen = Math.max(1024, Math.floor(sr * 4));
      const pinkBuf = ctx.createBuffer(1, pinkLen, sr);
      const pd = pinkBuf.getChannelData(0);
      const pinkTail = new Float32Array(fadeLen);
      let b0 = 0; let b1 = 0; let b2 = 0; let b3 = 0; let b4 = 0; let b5 = 0; let b6 = 0;
      for (let i = 0; i < pinkLen + fadeLen; i++) {
        const white = Math.random() * 2 - 1;
        b0 = 0.99886 * b0 + white * 0.0555179;
        b1 = 0.99332 * b1 + white * 0.0750759;
        b2 = 0.96900 * b2 + white * 0.1538520;
        b3 = 0.86650 * b3 + white * 0.3104856;
        b4 = 0.55000 * b4 + white * 0.5329522;
        b5 = -0.7616 * b5 - white * 0.0168980;
        const sample = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.075;
        b6 = white * 0.115926;
        if (i < pinkLen) pd[i] = sample;
        else pinkTail[i - pinkLen] = sample;
      }
      applyLoopCrossfade(pd, pinkTail);

      // 2. Seamless 4s brown noise buffer (leaky integrator for deep hearth, ocean swell, and distant thunder)
      const brownLen = Math.max(1024, Math.floor(sr * 4));
      const brownBuf = ctx.createBuffer(1, brownLen, sr);
      const bd = brownBuf.getChannelData(0);
      const brownTail = new Float32Array(fadeLen);
      let lastOut = 0;
      for (let i = 0; i < brownLen + fadeLen; i++) {
        const white = Math.random() * 2 - 1;
        lastOut = (lastOut + 0.032 * white) / 1.032;
        const sample = clamp(lastOut * 1.9, -0.9, 0.9);
        if (i < brownLen) bd[i] = sample;
        else brownTail[i - brownLen] = sample;
      }
      applyLoopCrossfade(bd, brownTail);

      // 3. Seamless 3s sparse granular noise buffer (falling snow rustle / light glass rain mist)
      const granLen = Math.max(1024, Math.floor(sr * 3));
      const granBuf = ctx.createBuffer(1, granLen, sr);
      const gd = granBuf.getChannelData(0);
      const granTail = new Float32Array(fadeLen);
      for (let i = 0; i < granLen + fadeLen; i++) {
        const w = Math.random() * 2 - 1;
        const sample = Math.random() < 0.28 ? w * (0.28 + Math.random() * 0.45) : w * 0.04;
        if (i < granLen) gd[i] = sample;
        else granTail[i - granLen] = sample;
      }
      applyLoopCrossfade(gd, granTail);

      // 4. Short decaying noise burst buffer (0.26s) for snow clumps, rain taps, wood crackles, and meteor air brush
      const impLen = Math.max(512, Math.floor(sr * 0.26));
      const impBuf = ctx.createBuffer(1, impLen, sr);
      const id = impBuf.getChannelData(0);
      for (let i = 0; i < impLen; i++) {
        const env = Math.pow(1 - i / impLen, 1.85);
        id[i] = (Math.random() * 2 - 1) * env * 0.72;
      }

      const master = ctx.createGain();
      master.gain.setValueAtTime(0.0001, ctx.currentTime);
      master.connect(ctx.destination);

      this.ctx = ctx;
      this.masterGain = master;
      this.buffers = { pink: pinkBuf, brown: brownBuf, granular: granBuf, impulse: impBuf };
      return true;
    } catch {
      return false;
    }
  }

  private targetMasterGain(): number {
    // Calibrated hushed range (-26dB to -12dB) so all 5 soundscapes feel gentle yet clearly audible.
    return clamp(this.volume * 0.36 * this.intensityScale, 0.0001, 0.46);
  }

  private connectWithPan(node: AudioNode, xRatio: number, target: AudioNode, now: number): void {
    if (this.ctx && typeof this.ctx.createStereoPanner === 'function') {
      const pan = this.ctx.createStereoPanner();
      pan.pan.setValueAtTime(clamp((xRatio - 0.5) * 1.15, -0.72, 0.72), now);
      node.connect(pan);
      pan.connect(target);
    } else {
      node.connect(target);
    }
  }

  private buildBed(effect: ActiveBackdropEffect): ActiveBed | null {
    if (!this.ctx || !this.masterGain || !this.buffers) return null;
    const ctx = this.ctx;
    const now = ctx.currentTime;
    const bus = ctx.createGain();
    bus.gain.setValueAtTime(0.0001, now);
    bus.gain.linearRampToValueAtTime(1.0, now + 0.45);
    bus.connect(this.masterGain);

    const sources: AudioScheduledSourceNode[] = [];
    const nodes: AudioNode[] = [bus];
    const bed: ActiveBed = { effect, bus, sources, nodes, pulseTimer: null, eventTimers: new Set(), retired: false };

    try {
      if (effect === 'snow') {
        // Distant hushed winter breeze + sparse snow-crystal rustle (midrange 500..2200Hz intentionally left open)
        const windSrc = ctx.createBufferSource();
        windSrc.buffer = this.buffers.pink;
        windSrc.loop = true;

        const windFilter = ctx.createBiquadFilter();
        windFilter.type = 'lowpass';
        windFilter.frequency.setValueAtTime(245, now);
        windFilter.Q.setValueAtTime(0.72, now);

        const windLfo = ctx.createOscillator();
        windLfo.type = 'sine';
        windLfo.frequency.setValueAtTime(0.11, now);
        const windLfoGain = ctx.createGain();
        windLfoGain.gain.setValueAtTime(75, now);
        windLfo.connect(windLfoGain);
        windLfoGain.connect(windFilter.frequency);

        const windGain = ctx.createGain();
        windGain.gain.setValueAtTime(0.46, now);

        windSrc.connect(windFilter);
        windFilter.connect(windGain);
        windGain.connect(bus);

        const rustleSrc = ctx.createBufferSource();
        rustleSrc.buffer = this.buffers.granular;
        rustleSrc.loop = true;

        const rustleFilter = ctx.createBiquadFilter();
        rustleFilter.type = 'bandpass';
        rustleFilter.frequency.setValueAtTime(3800, now);
        rustleFilter.Q.setValueAtTime(1.35, now);

        const rustleGain = ctx.createGain();
        rustleGain.gain.setValueAtTime(0.095, now);

        rustleSrc.connect(rustleFilter);
        rustleFilter.connect(rustleGain);
        rustleGain.connect(bus);

        windSrc.start(now);
        rustleSrc.start(now);
        windLfo.start(now);

        bed.windFilter = windFilter;
        bed.windGain = windGain;
        sources.push(windSrc, rustleSrc, windLfo);
        nodes.push(windFilter, windLfoGain, windGain, rustleFilter, rustleGain);
      } else if (effect === 'rain') {
        // Warm distant rain curtain + soft low rain body + delicate window-glass mist + stochastic raindrop taps
        const curtainSrc = ctx.createBufferSource();
        curtainSrc.buffer = this.buffers.pink;
        curtainSrc.loop = true;

        const curtainHp = ctx.createBiquadFilter();
        curtainHp.type = 'highpass';
        curtainHp.frequency.setValueAtTime(190, now);
        curtainHp.Q.setValueAtTime(0.6, now);

        const curtainLp = ctx.createBiquadFilter();
        curtainLp.type = 'lowpass';
        curtainLp.frequency.setValueAtTime(2150, now);
        curtainLp.Q.setValueAtTime(0.68, now);

        const rainLfo = ctx.createOscillator();
        rainLfo.type = 'sine';
        rainLfo.frequency.setValueAtTime(0.08, now);
        const rainLfoGain = ctx.createGain();
        rainLfoGain.gain.setValueAtTime(340, now);
        rainLfo.connect(rainLfoGain);
        rainLfoGain.connect(curtainLp.frequency);

        const curtainGain = ctx.createGain();
        curtainGain.gain.setValueAtTime(0.30, now);

        curtainSrc.connect(curtainHp);
        curtainHp.connect(curtainLp);
        curtainLp.connect(curtainGain);
        curtainGain.connect(bus);

        const bodySrc = ctx.createBufferSource();
        bodySrc.buffer = this.buffers.brown;
        bodySrc.loop = true;

        const bodyLp = ctx.createBiquadFilter();
        bodyLp.type = 'lowpass';
        bodyLp.frequency.setValueAtTime(340, now);
        bodyLp.Q.setValueAtTime(0.6, now);

        const bodyGain = ctx.createGain();
        bodyGain.gain.setValueAtTime(0.18, now);

        bodySrc.connect(bodyLp);
        bodyLp.connect(bodyGain);
        bodyGain.connect(bus);

        const mistSrc = ctx.createBufferSource();
        mistSrc.buffer = this.buffers.granular;
        mistSrc.loop = true;

        const mistBp = ctx.createBiquadFilter();
        mistBp.type = 'bandpass';
        mistBp.frequency.setValueAtTime(1800, now);
        mistBp.Q.setValueAtTime(0.95, now);

        const mistGain = ctx.createGain();
        mistGain.gain.setValueAtTime(0.085, now);

        mistSrc.connect(mistBp);
        mistBp.connect(mistGain);
        mistGain.connect(bus);

        curtainSrc.start(now);
        bodySrc.start(now);
        mistSrc.start(now);
        rainLfo.start(now);

        sources.push(curtainSrc, bodySrc, mistSrc, rainLfo);
        nodes.push(curtainHp, curtainLp, rainLfoGain, curtainGain, bodyLp, bodyGain, mistBp, mistGain);
        this.scheduleBedMicroPulse(bed);
      } else if (effect === 'embers') {
        // Warm low hearth convection rumble + soft flame air flutter + crisp firewood crackles
        const hearthSrc = ctx.createBufferSource();
        hearthSrc.buffer = this.buffers.brown;
        hearthSrc.loop = true;

        const hearthLp = ctx.createBiquadFilter();
        hearthLp.type = 'lowpass';
        hearthLp.frequency.setValueAtTime(160, now);
        hearthLp.Q.setValueAtTime(0.85, now);

        const hearthLfo = ctx.createOscillator();
        hearthLfo.type = 'sine';
        hearthLfo.frequency.setValueAtTime(0.17, now);
        const hearthLfoGain = ctx.createGain();
        hearthLfoGain.gain.setValueAtTime(42, now);
        hearthLfo.connect(hearthLfoGain);
        hearthLfoGain.connect(hearthLp.frequency);

        const hearthGain = ctx.createGain();
        hearthGain.gain.setValueAtTime(0.46, now);

        hearthSrc.connect(hearthLp);
        hearthLp.connect(hearthGain);
        hearthGain.connect(bus);

        const flameSrc = ctx.createBufferSource();
        flameSrc.buffer = this.buffers.pink;
        flameSrc.loop = true;

        const flameBp = ctx.createBiquadFilter();
        flameBp.type = 'bandpass';
        flameBp.frequency.setValueAtTime(420, now);
        flameBp.Q.setValueAtTime(1.05, now);

        const flameLfo = ctx.createOscillator();
        flameLfo.type = 'sine';
        flameLfo.frequency.setValueAtTime(0.31, now);
        const flameLfoGain = ctx.createGain();
        flameLfoGain.gain.setValueAtTime(85, now);
        flameLfo.connect(flameLfoGain);
        flameLfoGain.connect(flameBp.frequency);

        const flameGain = ctx.createGain();
        flameGain.gain.setValueAtTime(0.16, now);

        flameSrc.connect(flameBp);
        flameBp.connect(flameGain);
        flameGain.connect(bus);

        hearthSrc.start(now);
        flameSrc.start(now);
        hearthLfo.start(now);
        flameLfo.start(now);

        sources.push(hearthSrc, flameSrc, hearthLfo, flameLfo);
        nodes.push(hearthLp, hearthLfoGain, hearthGain, flameBp, flameLfoGain, flameGain);
        this.scheduleBedMicroPulse(bed);
      } else if (effect === 'abyss') {
        // Deep oceanic sub-current + slow tidal modulation + distant muffled wave shimmer + buoyant micro-bubbles
        const swellSrc = ctx.createBufferSource();
        swellSrc.buffer = this.buffers.brown;
        swellSrc.loop = true;

        const swellLp = ctx.createBiquadFilter();
        swellLp.type = 'lowpass';
        swellLp.frequency.setValueAtTime(145, now);
        swellLp.Q.setValueAtTime(1.15, now);

        const swellLfo = ctx.createOscillator();
        swellLfo.type = 'sine';
        swellLfo.frequency.setValueAtTime(0.07, now);
        const swellLfoGain = ctx.createGain();
        swellLfoGain.gain.setValueAtTime(46, now);
        swellLfo.connect(swellLfoGain);
        swellLfoGain.connect(swellLp.frequency);

        const swellGain = ctx.createGain();
        swellGain.gain.setValueAtTime(0.52, now);

        swellSrc.connect(swellLp);
        swellLp.connect(swellGain);
        swellGain.connect(bus);

        const waveSrc = ctx.createBufferSource();
        waveSrc.buffer = this.buffers.pink;
        waveSrc.loop = true;

        const waveBp = ctx.createBiquadFilter();
        waveBp.type = 'bandpass';
        waveBp.frequency.setValueAtTime(360, now);
        waveBp.Q.setValueAtTime(1.45, now);

        const waveLfo = ctx.createOscillator();
        waveLfo.type = 'sine';
        waveLfo.frequency.setValueAtTime(0.13, now);
        const waveLfoGain = ctx.createGain();
        waveLfoGain.gain.setValueAtTime(80, now);
        waveLfo.connect(waveLfoGain);
        waveLfoGain.connect(waveBp.frequency);

        const waveGain = ctx.createGain();
        waveGain.gain.setValueAtTime(0.14, now);

        waveSrc.connect(waveBp);
        waveBp.connect(waveGain);
        waveGain.connect(bus);

        swellSrc.start(now);
        waveSrc.start(now);
        swellLfo.start(now);
        waveLfo.start(now);

        sources.push(swellSrc, waveSrc, swellLfo, waveLfo);
        nodes.push(swellLp, swellLfoGain, swellGain, waveBp, waveLfoGain, waveGain);
        this.scheduleBedMicroPulse(bed);
      } else if (effect === 'meteors') {
        // Calm high-altitude nocturnal breeze + ultra-soft open-fifth velvet night pad + shooting-star air shimmer
        const airSrc = ctx.createBufferSource();
        airSrc.buffer = this.buffers.pink;
        airSrc.loop = true;

        const airBp = ctx.createBiquadFilter();
        airBp.type = 'bandpass';
        airBp.frequency.setValueAtTime(290, now);
        airBp.Q.setValueAtTime(0.75, now);

        const airLfo = ctx.createOscillator();
        airLfo.type = 'sine';
        airLfo.frequency.setValueAtTime(0.06, now);
        const airLfoGain = ctx.createGain();
        airLfoGain.gain.setValueAtTime(70, now);
        airLfo.connect(airLfoGain);
        airLfoGain.connect(airBp.frequency);

        const airGain = ctx.createGain();
        airGain.gain.setValueAtTime(0.32, now);

        airSrc.connect(airBp);
        airBp.connect(airGain);
        airGain.connect(bus);

        // Ultra-delicate warm harmonic fifth drone (A2 + E3) through deep lowpass for quiet observatory warmth
        const padLp = ctx.createBiquadFilter();
        padLp.type = 'lowpass';
        padLp.frequency.setValueAtTime(320, now);
        padLp.Q.setValueAtTime(0.5, now);

        const padGain = ctx.createGain();
        padGain.gain.setValueAtTime(0.052, now);

        const padLfo = ctx.createOscillator();
        padLfo.type = 'sine';
        padLfo.frequency.setValueAtTime(0.05, now);
        const padLfoGain = ctx.createGain();
        padLfoGain.gain.setValueAtTime(0.014, now);
        padLfo.connect(padLfoGain);
        padLfoGain.connect(padGain.gain);

        const osc1 = ctx.createOscillator();
        osc1.type = 'sine';
        osc1.frequency.setValueAtTime(110.0, now);

        const osc2 = ctx.createOscillator();
        osc2.type = 'sine';
        osc2.frequency.setValueAtTime(165.05, now);

        osc1.connect(padLp);
        osc2.connect(padLp);
        padLp.connect(padGain);
        padGain.connect(bus);

        airSrc.start(now);
        airLfo.start(now);
        padLfo.start(now);
        osc1.start(now);
        osc2.start(now);

        sources.push(airSrc, airLfo, padLfo, osc1, osc2);
        nodes.push(airBp, airLfoGain, airGain, padLp, padGain, padLfoGain);
        this.scheduleBedMicroPulse(bed);
      }

      return bed;
    } catch {
      this.cleanupBedNow(bed);
      return null;
    }
  }

  private scheduleBedMicroPulse(bed: ActiveBed): void {
    if (bed.retired || typeof window === 'undefined') return;
    const rate = this.intensity === 'subtle' ? 1.45 : this.intensity === 'balanced' ? 1.0 : 0.72;
    let delayMs = 1500;
    if (bed.effect === 'rain') delayMs = (140 + Math.random() * 280) * rate;
    else if (bed.effect === 'embers') delayMs = (240 + Math.random() * 960) * rate;
    else if (bed.effect === 'abyss') delayMs = (1700 + Math.random() * 2800) * rate;
    else if (bed.effect === 'meteors') delayMs = (4200 + Math.random() * 4400) * rate;
    else return;

    bed.pulseTimer = this.scheduleTimer(() => {
      bed.pulseTimer = null;
      if (bed.retired || !this.running || this.activeBed !== bed) return;
      if (this.ctx && this.ctx.state === 'running') {
        const xRatio = 0.1 + Math.random() * 0.8;
        if (bed.effect === 'rain') {
          this.triggerRainTap(0.32 + Math.random() * 0.45, xRatio, bed.bus);
        } else if (bed.effect === 'embers') {
          this.triggerEmberCrackle(0.35 + Math.random() * 0.65, xRatio, bed.bus);
          if (Math.random() < 0.28) {
            this.scheduleBedTimer(bed, () => {
              if (!bed.retired && this.running && this.activeBed === bed && this.ctx?.state === 'running') {
                this.triggerEmberCrackle(0.25 + Math.random() * 0.45, clamp(xRatio + (Math.random() - 0.5) * 0.18, 0.08, 0.92), bed.bus);
              }
            }, 55 + Math.random() * 110);
          }
        } else if (bed.effect === 'abyss') {
          this.triggerAbyssBubble(0.25 + Math.random() * 0.65, xRatio, bed.bus);
        } else if (bed.effect === 'meteors') {
          this.triggerMeteorShimmer(0.45 + Math.random() * 0.35, xRatio, bed.bus);
        }
      }
      this.scheduleBedMicroPulse(bed);
    }, Math.round(delayMs));
  }

  private cleanupBedNow(bed: ActiveBed): void {
    bed.retired = true;
    this.retiringBeds.delete(bed);
    if (bed.pulseTimer) {
      this.cancelTimer(bed.pulseTimer);
      bed.pulseTimer = null;
    }
    this.cancelBedEventTimers(bed);
    for (const src of bed.sources) {
      try {
        src.stop();
      } catch {
        // already stopped
      }
    }
    for (const n of bed.nodes) {
      try {
        n.disconnect();
      } catch {
        // already disconnected
      }
    }
    bed.sources.length = 0;
    bed.nodes.length = 0;
  }

  private retireBed(bed: ActiveBed): void {
    bed.retired = true;
    this.retiringBeds.add(bed);
    if (bed.pulseTimer) {
      this.cancelTimer(bed.pulseTimer);
      bed.pulseTimer = null;
    }
    this.cancelBedEventTimers(bed);
    if (!this.ctx) {
      this.cleanupBedNow(bed);
      return;
    }
    try {
      const now = this.ctx.currentTime;
      bed.bus.gain.cancelScheduledValues(now);
      bed.bus.gain.setValueAtTime(Math.max(0.0001, bed.bus.gain.value), now);
      bed.bus.gain.linearRampToValueAtTime(0.0001, now + 0.34);
    } catch {
      // ignore scheduling errors
    }
    this.scheduleTimer(() => this.cleanupBedNow(bed), 400);
  }

  private triggerRainTap(intensity: number, xRatio: number, target: AudioNode): void {
    if (!this.ctx || !this.buffers) return;
    const now = this.ctx.currentTime;
    try {
      const src = this.ctx.createBufferSource();
      src.buffer = this.buffers.impulse;

      const bp = this.ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.setValueAtTime(1050 + Math.random() * 1450, now);
      bp.Q.setValueAtTime(2.2 + Math.random() * 1.4, now);

      const g = this.ctx.createGain();
      const peak = (0.045 + intensity * 0.085) * (0.75 + Math.random() * 0.4);
      const dur = 0.024 + Math.random() * 0.022;
      g.gain.setValueAtTime(0.0001, now);
      g.gain.linearRampToValueAtTime(peak, now + 0.004);
      g.gain.exponentialRampToValueAtTime(0.0001, now + dur);

      src.connect(bp);
      bp.connect(g);
      this.connectWithPan(g, xRatio, target, now);
      src.start(now);
      src.stop(now + dur + 0.01);
    } catch {
      // ignore transient errors
    }
  }

  private triggerDistantThunder(bed: ActiveBed, intensity: number, xRatio: number): void {
    if (bed.retired || !this.running || !this.ctx || !this.buffers || this.activeBed !== bed || bed.effect !== 'rain') return;
    if (this.ctx.state !== 'running') return;
    const target = bed.bus;
    const now = this.ctx.currentTime;
    try {
      const src = this.ctx.createBufferSource();
      src.buffer = this.buffers.brown;
      src.loop = true;

      const lp = this.ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.setValueAtTime(135 + intensity * 45, now);
      lp.frequency.linearRampToValueAtTime(78, now + 3.0);
      lp.Q.setValueAtTime(0.9, now);

      const g = this.ctx.createGain();
      const peak = 0.28 + intensity * 0.24;
      g.gain.setValueAtTime(0.0001, now);
      g.gain.linearRampToValueAtTime(peak, now + 0.28);
      g.gain.linearRampToValueAtTime(peak * 0.56, now + 0.95);
      g.gain.linearRampToValueAtTime(peak * 0.72, now + 1.45);
      g.gain.exponentialRampToValueAtTime(0.0001, now + 3.25);

      src.connect(lp);
      lp.connect(g);
      this.connectWithPan(g, xRatio, target, now);
      src.start(now);
      src.stop(now + 3.35);
    } catch {
      // ignore transient errors
    }
  }

  private triggerEmberCrackle(intensity: number, xRatio: number, target: AudioNode): void {
    if (!this.ctx || !this.buffers) return;
    const now = this.ctx.currentTime;
    try {
      // Crisp dry firewood spark pop
      const src = this.ctx.createBufferSource();
      src.buffer = this.buffers.impulse;

      const bp = this.ctx.createBiquadFilter();
      bp.type = 'bandpass';
      const isDeepSnap = Math.random() < 0.26;
      bp.frequency.setValueAtTime(isDeepSnap ? 640 + Math.random() * 420 : 2200 + Math.random() * 2600, now);
      bp.Q.setValueAtTime(isDeepSnap ? 2.6 : 3.0 + Math.random() * 1.8, now);

      const g = this.ctx.createGain();
      const peak = (isDeepSnap ? 0.14 : 0.11) + intensity * 0.14;
      const dur = isDeepSnap ? 0.038 : 0.016 + Math.random() * 0.014;
      g.gain.setValueAtTime(0.0001, now);
      g.gain.linearRampToValueAtTime(peak, now + 0.0025);
      g.gain.exponentialRampToValueAtTime(0.0001, now + dur);

      src.connect(bp);
      bp.connect(g);
      this.connectWithPan(g, xRatio, target, now);
      src.start(now);
      src.stop(now + dur + 0.01);
    } catch {
      // ignore transient errors
    }
  }

  private triggerAbyssBubble(intensity: number, xRatio: number, target: AudioNode): void {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    try {
      // Minnaert underwater bubble resonance: gentle upward frequency chirp through warm lowpass
      const osc = this.ctx.createOscillator();
      osc.type = 'sine';
      const baseHz = 480 - clamp(intensity, 0, 1) * 190 + (Math.random() - 0.5) * 60;
      const dur = 0.062 + intensity * 0.032;
      osc.frequency.setValueAtTime(baseHz, now);
      osc.frequency.exponentialRampToValueAtTime(baseHz * 1.62, now + dur);

      const lp = this.ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.setValueAtTime(860, now);
      lp.Q.setValueAtTime(0.7, now);

      const g = this.ctx.createGain();
      const peak = 0.042 + intensity * 0.042;
      g.gain.setValueAtTime(0.0001, now);
      g.gain.linearRampToValueAtTime(peak, now + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, now + dur);

      osc.connect(lp);
      lp.connect(g);
      this.connectWithPan(g, xRatio, target, now);
      osc.start(now);
      osc.stop(now + dur + 0.015);
    } catch {
      // ignore transient errors
    }
  }

  private triggerMeteorShimmer(intensity: number, xRatio: number, target: AudioNode): void {
    if (!this.ctx || !this.buffers) return;
    const now = this.ctx.currentTime;
    try {
      // 1. Delicate high-sky airy brush
      const src = this.ctx.createBufferSource();
      src.buffer = this.buffers.impulse;

      const bp = this.ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.setValueAtTime(1950, now);
      bp.frequency.exponentialRampToValueAtTime(680, now + 0.24);
      bp.Q.setValueAtTime(1.8, now);

      const airG = this.ctx.createGain();
      airG.gain.setValueAtTime(0.0001, now);
      airG.gain.linearRampToValueAtTime(0.045 + intensity * 0.045, now + 0.045);
      airG.gain.exponentialRampToValueAtTime(0.0001, now + 0.25);

      src.connect(bp);
      bp.connect(airG);
      this.connectWithPan(airG, xRatio, target, now);
      src.start(now);
      src.stop(now + 0.26);

      // 2. Whisper-quiet crystalline starlight harmonic chime
      const osc = this.ctx.createOscillator();
      osc.type = 'sine';
      const note = METEOR_SHIMMER_HZ[Math.floor(Math.random() * METEOR_SHIMMER_HZ.length)];
      osc.frequency.setValueAtTime(note, now);
      osc.frequency.linearRampToValueAtTime(note * 0.994, now + 1.3);

      const chimeG = this.ctx.createGain();
      const peak = 0.024 + intensity * 0.022;
      chimeG.gain.setValueAtTime(0.0001, now);
      chimeG.gain.linearRampToValueAtTime(peak, now + 0.075);
      chimeG.gain.exponentialRampToValueAtTime(0.0001, now + 1.35);

      osc.connect(chimeG);
      this.connectWithPan(chimeG, xRatio, target, now);
      osc.start(now);
      osc.stop(now + 1.38);
    } catch {
      // ignore transient errors
    }
  }

  public sync(effect: BackdropEffect, intensity: BackdropIntensity, enabled: boolean, visible: boolean): void {
    this.intensity = intensity;
    this.intensityScale = intensity === 'subtle' ? 0.68 : intensity === 'balanced' ? 0.96 : 1.18;
    const shouldPlay = enabled && visible && effect !== 'none';
    if (shouldPlay) {
      this.start(effect);
    } else {
      this.stop();
    }
  }

  public setVolume(v: number): void {
    this.volume = clamp(v, 0.05, 1);
    if (!this.running || !this.ctx || !this.masterGain) return;
    const now = this.ctx.currentTime;
    this.masterGain.gain.cancelScheduledValues(now);
    this.masterGain.gain.setValueAtTime(Math.max(0.0001, this.masterGain.gain.value), now);
    this.masterGain.gain.linearRampToValueAtTime(this.targetMasterGain(), now + 0.14);
  }

  public start(effect: ActiveBackdropEffect = 'snow'): void {
    if (this.suspendTimer) {
      globalThis.clearTimeout(this.suspendTimer);
      this.suspendTimer = null;
    }
    if (!this.ensureContext() || !this.ctx || !this.masterGain) return;

    this.running = true;
    this.activeEffect = effect;

    if (this.ctx.state === 'suspended') {
      this.requestResume(this.ctx);
    } else if (this.suspending) {
      this.bindUnlock();
    } else {
      this.unbindUnlock();
    }

    if (!this.activeBed || this.activeBed.effect !== effect) {
      if (this.activeBed) {
        this.retireBed(this.activeBed);
        this.activeBed = null;
      }
      this.activeBed = this.buildBed(effect);
    }

    const now = this.ctx.currentTime;
    this.masterGain.gain.cancelScheduledValues(now);
    this.masterGain.gain.setValueAtTime(Math.max(0.0001, this.masterGain.gain.value), now);
    this.masterGain.gain.linearRampToValueAtTime(this.targetMasterGain(), now + 0.44);
  }

  public stop(): void {
    this.unbindUnlock();
    if (!this.running && !this.activeBed && (!this.ctx || this.ctx.state === 'suspended')) return;
    this.running = false;
    this.suspending = false;
    this.activeEffect = null;

    if (this.activeBed) {
      this.retireBed(this.activeBed);
      this.activeBed = null;
    }

    if (!this.ctx || !this.masterGain) return;
    const now = this.ctx.currentTime;
    this.masterGain.gain.cancelScheduledValues(now);
    this.masterGain.gain.setValueAtTime(Math.max(0.0001, this.masterGain.gain.value), now);
    this.masterGain.gain.linearRampToValueAtTime(0.0001, now + 0.36);

    if (this.suspendTimer) globalThis.clearTimeout(this.suspendTimer);
    const ctxRef = this.ctx;
    this.suspendTimer = globalThis.setTimeout(() => {
      this.suspendTimer = null;
      if (!this.running && this.ctx === ctxRef) {
        this.requestSuspend(ctxRef);
      }
    }, 420);
  }

  public handleEvent(ev: BackdropSoundEvent): void {
    if (!this.running || !this.ctx || this.ctx.state !== 'running') return;
    const bed = this.activeBed;
    if (!bed || bed.retired || bed.effect !== ev.effect) return;
    const now = this.ctx.currentTime;

    if (ev.effect === 'snow') {
      if (ev.type === 'gust' && bed.windFilter && bed.windGain) {
        const peakFreq = 265 + ev.intensity * 265;
        bed.windFilter.frequency.cancelScheduledValues(now);
        bed.windFilter.frequency.setValueAtTime(Math.max(120, bed.windFilter.frequency.value), now);
        bed.windFilter.frequency.linearRampToValueAtTime(peakFreq, now + 1.1);
        bed.windFilter.frequency.linearRampToValueAtTime(245, now + 3.4);

        bed.windGain.gain.cancelScheduledValues(now);
        bed.windGain.gain.setValueAtTime(Math.max(0.1, bed.windGain.gain.value), now);
        bed.windGain.gain.linearRampToValueAtTime(0.46 + ev.intensity * 0.26, now + 1.1);
        bed.windGain.gain.linearRampToValueAtTime(0.46, now + 3.4);
        return;
      }

      if (ev.type === 'clump' && this.buffers) {
        try {
          const src = this.ctx.createBufferSource();
          src.buffer = this.buffers.impulse;

          const lp = this.ctx.createBiquadFilter();
          lp.type = 'lowpass';
          lp.frequency.setValueAtTime(340 + ev.intensity * 220, now);
          lp.Q.setValueAtTime(0.8, now);

          const g = this.ctx.createGain();
          const peak = 0.16 + ev.intensity * 0.18;
          g.gain.setValueAtTime(0.0001, now);
          g.gain.linearRampToValueAtTime(peak, now + 0.025);
          g.gain.exponentialRampToValueAtTime(0.0001, now + 0.22);

          src.connect(lp);
          lp.connect(g);
          this.connectWithPan(g, ev.xRatio, bed.bus, now);
          src.start(now);
          src.stop(now + 0.24);
        } catch {
          // ignore transient audio node scheduling errors
        }
      }
      return;
    }

    if (ev.effect === 'rain') {
      if (ev.type === 'splash') {
        this.triggerRainTap(ev.intensity, ev.xRatio, bed.bus);
      } else if (ev.type === 'lightning') {
        const delayMs = 460 + Math.random() * 520;
        this.scheduleBedTimer(bed, () => this.triggerDistantThunder(bed, ev.intensity, ev.xRatio), Math.round(delayMs));
      }
      return;
    }

    if (ev.effect === 'embers' && ev.type === 'crackle') {
      this.triggerEmberCrackle(ev.intensity, ev.xRatio, bed.bus);
      return;
    }

    if (ev.effect === 'abyss' && ev.type === 'bubble') {
      this.triggerAbyssBubble(ev.intensity, ev.xRatio, bed.bus);
      return;
    }

    if (ev.effect === 'meteors' && ev.type === 'meteor') {
      this.triggerMeteorShimmer(ev.intensity, ev.xRatio, bed.bus);
    }
  }

  public handleSnowEvent(ev: SnowSoundEvent): void {
    this.handleEvent({ effect: 'snow', type: ev.type, intensity: ev.intensity, xRatio: ev.xRatio });
  }

  public isRunning(): boolean {
    return this.running;
  }

  public getActiveEffect(): ActiveBackdropEffect | null {
    return this.activeEffect;
  }

  public dispose(): void {
    this.unbindUnlock();
    if (this.suspendTimer) {
      globalThis.clearTimeout(this.suspendTimer);
      this.suspendTimer = null;
    }
    this.running = false;
    this.suspending = false;
    this.activeEffect = null;
    if (this.activeBed) {
      this.cleanupBedNow(this.activeBed);
      this.activeBed = null;
    }
    for (const oldBed of Array.from(this.retiringBeds)) {
      this.cleanupBedNow(oldBed);
    }
    this.retiringBeds.clear();
    this.clearAllPendingTimers();
    this.buffers = null;
    this.masterGain = null;
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
    }
  }
}

export const ambientSoundscape = new AmbientSoundscape();
export { AmbientSoundscape as SnowSoundscape };
export const snowSoundscape = ambientSoundscape;
