import type { ComposerSceneState } from '../composerScene.ts';
import type { UiTheme } from '../theme.ts';

export interface ComposerSceneMountOptions {
  /** Whether the host container is a live composer or a Settings preview stage. */
  preview?: boolean;
  /** Initial UI theme ('midnight' | 'obsidian'). */
  theme: UiTheme;
  /** Target animation FPS (quantized to display refresh rate). */
  targetFps?: number;
}

export interface ComposerSceneInstance {
  syncState(state: ComposerSceneState): void;
  setTheme(theme: UiTheme): void;
  resize(): void;
  destroy(): void;
}
