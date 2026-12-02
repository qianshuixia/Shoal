import { useSyncExternalStore } from 'react';
import type { BackdropEffect, BackdropIntensity } from './backdrop.ts';
import type { SnowSoundEvent } from './backdropEngine.ts';

// Procedural Web Audio winter snow soundscape (zero external audio files, muted by default).
// Deliberately leaves midrange (500Hz..2200Hz) open to preserve the hushed acoustic damping of fresh snow:
// - Distant low winter breeze (pink noise -> slow LFO lowpass 180..420Hz)
// - Delicate falling snow rustle (sparse granular white noise -> bandpass 3200..4600Hz)
// - Physics-synced gusts & soft snow-clump thuds from BackdropEngine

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

function readStoredVolume(): number {
  try {
    const raw = Number(localStorage.getItem(AUDIO_VOLUME_KEY));
    return Number.isFinite(raw) ? clamp(raw, 0.05, 1) : DEFAULT_BACKDROP_AUDIO_VOLUME;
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
  snowSoundscape.setVolume(val);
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

export class SnowSoundscape {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private windFilter: BiquadFilterNode | null = null;
  private windGain: GainNode | null = null;
  private rustleGain: GainNode | null = null;
  private windSource: AudioBufferSourceNode | null = null;
  private rustleSource: AudioBufferSourceNode | null = null;
  private windLfo: OscillatorNode | null = null;
  private clumpBuffer: AudioBuffer | null = null;
  private running = false;
  private suspendTimer = 0;
  private volume = audioVolume;
  private intensityScale = 1.0;

  private ensureGraph(): boolean {
    if (this.ctx) return true;
    const Ctor = resolveAudioContextCtor();
    if (!Ctor) return false;
    try {
      const ctx = new Ctor();
      const sr = ctx.sampleRate || 44100;

      // 1. Pink-ish noise buffer (3s loop) for hushed winter breeze
      const windLen = Math.max(1024, Math.floor(sr * 3));
      const windBuf = ctx.createBuffer(1, windLen, sr);
      const wd = windBuf.getChannelData(0);
      let b0 = 0; let b1 = 0; let b2 = 0; let b3 = 0; let b4 = 0; let b5 = 0; let b6 = 0;
      for (let i = 0; i < windLen; i++) {
        const white = Math.random() * 2 - 1;
        b0 = 0.99886 * b0 + white * 0.0555179;
        b1 = 0.99332 * b1 + white * 0.0750759;
        b2 = 0.96900 * b2 + white * 0.1538520;
        b3 = 0.86650 * b3 + white * 0.3104856;
        b4 = 0.55000 * b4 + white * 0.5329522;
        b5 = -0.7616 * b5 - white * 0.0168980;
        wd[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.06;
        b6 = white * 0.115926;
      }

      // 2. Sparse granular white-noise buffer (2.5s loop) for delicate falling snow rustle
      const rustleLen = Math.max(1024, Math.floor(sr * 2.5));
      const rustleBuf = ctx.createBuffer(1, rustleLen, sr);
      const rd = rustleBuf.getChannelData(0);
      for (let i = 0; i < rustleLen; i++) {
        const w = Math.random() * 2 - 1;
        // Sparse micro-flakes brushing air/window
        rd[i] = Math.random() < 0.28 ? w * (0.28 + Math.random() * 0.45) : w * 0.04;
      }

      // 3. Soft low-frequency clump thud buffer (0.22s)
      const clumpLen = Math.max(512, Math.floor(sr * 0.22));
      const clumpBuf = ctx.createBuffer(1, clumpLen, sr);
      const cd = clumpBuf.getChannelData(0);
      for (let i = 0; i < clumpLen; i++) {
        const env = Math.pow(1 - i / clumpLen, 1.8);
        cd[i] = (Math.random() * 2 - 1) * env * 0.65;
      }
      this.clumpBuffer = clumpBuf;

      const master = ctx.createGain();
      master.gain.setValueAtTime(0.0001, ctx.currentTime);
      master.connect(ctx.destination);

      // Breeze chain: windSource -> lowpass -> windGain -> master
      const windSrc = ctx.createBufferSource();
      windSrc.buffer = windBuf;
      windSrc.loop = true;

      const windFilter = ctx.createBiquadFilter();
      windFilter.type = 'lowpass';
      windFilter.frequency.setValueAtTime(240, ctx.currentTime);
      windFilter.Q.setValueAtTime(0.7, ctx.currentTime);

      const windLfo = ctx.createOscillator();
      windLfo.type = 'sine';
      windLfo.frequency.setValueAtTime(0.11, ctx.currentTime);
      const windLfoGain = ctx.createGain();
      windLfoGain.gain.setValueAtTime(75, ctx.currentTime);
      windLfo.connect(windLfoGain);
      windLfoGain.connect(windFilter.frequency);

      const windGain = ctx.createGain();
      windGain.gain.setValueAtTime(0.42, ctx.currentTime);

      windSrc.connect(windFilter);
      windFilter.connect(windGain);
      windGain.connect(master);

      // Falling snow rustle chain: rustleSource -> bandpass -> rustleGain -> master
      const rustleSrc = ctx.createBufferSource();
      rustleSrc.buffer = rustleBuf;
      rustleSrc.loop = true;

      const rustleFilter = ctx.createBiquadFilter();
      rustleFilter.type = 'bandpass';
      rustleFilter.frequency.setValueAtTime(3800, ctx.currentTime);
      rustleFilter.Q.setValueAtTime(1.35, ctx.currentTime);

      const rustleGain = ctx.createGain();
      rustleGain.gain.setValueAtTime(0.085, ctx.currentTime);

      rustleSrc.connect(rustleFilter);
      rustleFilter.connect(rustleGain);
      rustleGain.connect(master);

      windSrc.start();
      rustleSrc.start();
      windLfo.start();

      this.ctx = ctx;
      this.masterGain = master;
      this.windFilter = windFilter;
      this.windGain = windGain;
      this.rustleGain = rustleGain;
      this.windSource = windSrc;
      this.rustleSource = rustleSrc;
      this.windLfo = windLfo;
      return true;
    } catch {
      return false;
    }
  }

  private targetMasterGain(): number {
    // Keep winter ambience hushed (-24dB to -14dB range) so coding focus stays serene.
    return clamp(this.volume * 0.24 * this.intensityScale, 0.0001, 0.32);
  }

  public sync(effect: BackdropEffect, intensity: BackdropIntensity, enabled: boolean, visible: boolean): void {
    this.intensityScale = intensity === 'subtle' ? 0.65 : intensity === 'balanced' ? 0.92 : 1.15;
    const shouldPlay = enabled && visible && effect === 'snow';
    if (shouldPlay) this.start();
    else this.stop();
  }

  public setVolume(v: number): void {
    this.volume = clamp(v, 0.05, 1);
    if (!this.running || !this.ctx || !this.masterGain) return;
    const now = this.ctx.currentTime;
    this.masterGain.gain.cancelScheduledValues(now);
    this.masterGain.gain.setValueAtTime(Math.max(0.0001, this.masterGain.gain.value), now);
    this.masterGain.gain.linearRampToValueAtTime(this.targetMasterGain(), now + 0.14);
  }

  public start(): void {
    if (this.suspendTimer) {
      clearTimeout(this.suspendTimer);
      this.suspendTimer = 0;
    }
    if (!this.ensureGraph() || !this.ctx || !this.masterGain) return;
    this.running = true;
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }
    const now = this.ctx.currentTime;
    this.masterGain.gain.cancelScheduledValues(now);
    this.masterGain.gain.setValueAtTime(Math.max(0.0001, this.masterGain.gain.value), now);
    this.masterGain.gain.linearRampToValueAtTime(this.targetMasterGain(), now + 0.48);
  }

  public stop(): void {
    if (!this.running && (!this.ctx || this.ctx.state === 'suspended')) return;
    this.running = false;
    if (!this.ctx || !this.masterGain) return;
    const now = this.ctx.currentTime;
    this.masterGain.gain.cancelScheduledValues(now);
    this.masterGain.gain.setValueAtTime(Math.max(0.0001, this.masterGain.gain.value), now);
    this.masterGain.gain.linearRampToValueAtTime(0.0001, now + 0.36);
    if (this.suspendTimer) clearTimeout(this.suspendTimer);
    const ctxRef = this.ctx;
    this.suspendTimer = window.setTimeout(() => {
      this.suspendTimer = 0;
      if (!this.running && ctxRef.state === 'running') {
        void ctxRef.suspend().catch(() => {});
      }
    }, 420);
  }

  public handleSnowEvent(ev: SnowSoundEvent): void {
    if (!this.running || !this.ctx || this.ctx.state !== 'running') return;
    const now = this.ctx.currentTime;

    if (ev.type === 'gust' && this.windFilter && this.windGain) {
      const peakFreq = 260 + ev.intensity * 260;
      this.windFilter.frequency.cancelScheduledValues(now);
      this.windFilter.frequency.setValueAtTime(Math.max(120, this.windFilter.frequency.value), now);
      this.windFilter.frequency.linearRampToValueAtTime(peakFreq, now + 1.1);
      this.windFilter.frequency.linearRampToValueAtTime(240, now + 3.4);

      this.windGain.gain.cancelScheduledValues(now);
      this.windGain.gain.setValueAtTime(Math.max(0.1, this.windGain.gain.value), now);
      this.windGain.gain.linearRampToValueAtTime(0.42 + ev.intensity * 0.26, now + 1.1);
      this.windGain.gain.linearRampToValueAtTime(0.42, now + 3.4);
      return;
    }

    if (ev.type === 'clump' && this.clumpBuffer && this.masterGain) {
      try {
        const src = this.ctx.createBufferSource();
        src.buffer = this.clumpBuffer;

        const lp = this.ctx.createBiquadFilter();
        lp.type = 'lowpass';
        lp.frequency.setValueAtTime(340 + ev.intensity * 220, now);
        lp.Q.setValueAtTime(0.8, now);

        const g = this.ctx.createGain();
        const peak = 0.16 + ev.intensity * 0.18;
        g.gain.setValueAtTime(0.0001, now);
        g.gain.linearRampToValueAtTime(peak, now + 0.025);
        g.gain.exponentialRampToValueAtTime(0.0001, now + 0.21);

        src.connect(lp);
        lp.connect(g);
        if (typeof this.ctx.createStereoPanner === 'function') {
          const pan = this.ctx.createStereoPanner();
          pan.pan.setValueAtTime(clamp((ev.xRatio - 0.5) * 1.1, -0.7, 0.7), now);
          g.connect(pan);
          pan.connect(this.masterGain);
        } else {
          g.connect(this.masterGain);
        }
        src.start(now);
        src.stop(now + 0.22);
      } catch {
        // ignore transient audio node scheduling errors
      }
    }
  }

  public isRunning(): boolean {
    return this.running;
  }

  public dispose(): void {
    if (this.suspendTimer) {
      clearTimeout(this.suspendTimer);
      this.suspendTimer = 0;
    }
    this.running = false;
    try {
      this.windSource?.stop();
      this.rustleSource?.stop();
      this.windLfo?.stop();
    } catch {
      // ignore already stopped
    }
    this.windSource = null;
    this.rustleSource = null;
    this.windLfo = null;
    this.windFilter = null;
    this.windGain = null;
    this.rustleGain = null;
    this.masterGain = null;
    this.clumpBuffer = null;
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
    }
  }
}

export const snowSoundscape = new SnowSoundscape();
