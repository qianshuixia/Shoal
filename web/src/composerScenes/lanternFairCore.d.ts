export interface LanternSprites {
  warm: HTMLCanvasElement;
  steam: HTMLCanvasElement;
  orange: HTMLCanvasElement;
  fire: HTMLCanvasElement;
  gold: HTMLCanvasElement;
}

export interface LanternConfig {
  enabled?: boolean;
  targetFps?: number;
  sparksEnabled?: boolean;
  fireworksEnabled?: boolean;
  contextMeterEnabled?: boolean;
  cacheGlowEnabled?: boolean;
}

export interface LanternGarland {
  draw(dt: number, intensity?: number): void;
  place(available: boolean, clipped?: boolean): void;
  update(pct: number, reset?: boolean, compressed?: boolean): void;
  settle(): void;
  destroy(): void;
}

export interface LanternWalkers {
  resize(): void;
  draw(state: string, dt: number): void;
  paint(): void;
  destroy(): void;
}

export interface LanternProcession {
  resize(width: number, height: number, marketWidth: number): void;
  reveal(): void;
  update(nextState: string, options: LanternConfig): void;
  burst(): void;
  destroy(): void;
}

export function getSprites(doc: Document): LanternSprites;
export function createGarland(
  canvas: HTMLCanvasElement,
  motion: MediaQueryList,
  config: LanternConfig,
  sprites: LanternSprites,
): LanternGarland;
export function createWalkers(
  bridge: HTMLCanvasElement,
  tower: HTMLCanvasElement,
  passage: HTMLCanvasElement,
  motion: MediaQueryList,
  sprites: LanternSprites,
): LanternWalkers;
export function createProcession(
  canvas: HTMLCanvasElement,
  motion: MediaQueryList,
  embers: HTMLCanvasElement,
  garland: LanternGarland,
  walkers: LanternWalkers,
  sprites: LanternSprites,
): LanternProcession;
