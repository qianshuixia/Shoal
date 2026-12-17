import { useEffect, useRef, type RefObject } from 'react';
import type { ComposerSceneId, ComposerSceneState } from '../composerScene.ts';
import { useUiTheme } from '../theme.ts';
import type { ComposerSceneInstance } from './types.ts';
import './composerScenes.css';

interface ComposerSceneBridgeProps {
  cardRef: RefObject<HTMLDivElement | null>;
  sceneId: ComposerSceneId;
  state: ComposerSceneState;
  preview?: boolean;
}

/**
 * Lazily mounts the Lantern Fair (上元灯市) miniature scene into React-owned empty host containers
 * inside a composer card. When disabled ('none'), zero engine bundles, canvases, or images are loaded.
 */
export function ComposerSceneBridge({
  cardRef,
  sceneId,
  state,
  preview = false,
}: ComposerSceneBridgeProps) {
  const theme = useUiTheme();
  const enabled = sceneId === 'lantern-fair';
  const stageRef = useRef<HTMLDivElement>(null);
  const friezeRef = useRef<HTMLDivElement>(null);
  const instanceRef = useRef<ComposerSceneInstance | null>(null);
  const latestStateRef = useRef<ComposerSceneState>(state);
  const latestThemeRef = useRef(theme);
  latestStateRef.current = state;
  latestThemeRef.current = theme;

  useEffect(() => {
    const card = cardRef.current;
    const stage = stageRef.current;
    const frieze = friezeRef.current;
    if (!card || !enabled || !stage || !frieze) {
      if (card) {
        card.removeAttribute('data-composer-scene');
        card.removeAttribute('data-scene-yield');
      }
      return;
    }

    let cancelled = false;
    card.setAttribute('data-composer-scene', 'lantern-fair');
    card.toggleAttribute('data-scene-yield', Boolean(latestStateRef.current.yieldHeadroom));

    async function mount() {
      if (!card || !stage || !frieze) return;
      try {
        const mod = await import('./lanternFairEngine.ts');
        if (cancelled) return;
        const inst = mod.mountLanternFairScene(card, stage, frieze, {
          preview,
          theme: latestThemeRef.current,
          targetFps: 30,
        });
        if (cancelled) {
          inst.destroy();
          return;
        }
        instanceRef.current = inst;
        inst.syncState(latestStateRef.current);
      } catch {
        // Degrade silently (e.g. stale asset hash across reloads) without leaving reserved headroom
        if (!cancelled) {
          card.removeAttribute('data-composer-scene');
          card.removeAttribute('data-scene-yield');
        }
      }
    }

    void mount();

    return () => {
      cancelled = true;
      const inst = instanceRef.current;
      instanceRef.current = null;
      inst?.destroy();
      card.removeAttribute('data-composer-scene');
      card.removeAttribute('data-scene-yield');
    };
  }, [cardRef, enabled, preview]);

  useEffect(() => {
    instanceRef.current?.setTheme(theme);
  }, [theme]);

  useEffect(() => {
    const card = cardRef.current;
    if (card && enabled && card.hasAttribute('data-composer-scene')) {
      card.toggleAttribute('data-scene-yield', Boolean(state.yieldHeadroom));
    }
    instanceRef.current?.syncState(state);
  }, [
    cardRef,
    enabled,
    state.activity,
    state.usedPercent,
    state.cacheHitRate,
    state.completeSeq,
    state.compactSeq,
    state.obstructed,
    state.yieldHeadroom,
    state.typingDense,
  ]);

  if (!enabled) return null;

  return (
    <>
      <div ref={stageRef} className="cs-lf-stage" aria-hidden="true" />
      <div ref={friezeRef} className="cs-lf-frieze" aria-hidden="true" />
    </>
  );
}
