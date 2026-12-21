import { useSyncExternalStore } from 'react';
import type { Project } from '../../shared/protocol.ts';

// Privacy mode:
// - 'projects' (default): masks protected project names and local paths while keeping task titles, live status, and chats clear.
// - 'full': masks everything marked [data-private] (task titles, previews, messages, files, images) for full-screen redaction.
export type PrivacyMode = 'projects' | 'full';

export interface PrivacyState {
  on: boolean;
  mode: PrivacyMode;
  /** True only when privacy is enabled and set to full masking mode. */
  full: boolean;
}

export const PRIVACY_KEY = 'wb.privacy';
export const PRIVACY_MODE_KEY = 'wb.privacy.mode';

function readStorage(key: string): string | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, value);
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

function parseMode(raw: string | null): PrivacyMode {
  return raw === 'full' ? 'full' : 'projects';
}

const listeners = new Set<() => void>();
let snapshot: PrivacyState = (() => {
  const on = readStorage(PRIVACY_KEY) === '1';
  const mode = parseMode(readStorage(PRIVACY_MODE_KEY));
  return { on, mode, full: on && mode === 'full' };
})();

function emit(): void {
  listeners.forEach((l) => l());
}

export function getPrivacyState(): PrivacyState {
  return snapshot;
}

export function setPrivacy(next: boolean): void {
  if (snapshot.on === next) return;
  snapshot = { on: next, mode: snapshot.mode, full: next && snapshot.mode === 'full' };
  writeStorage(PRIVACY_KEY, next ? '1' : '0');
  emit();
}

export function setPrivacyMode(next: PrivacyMode): void {
  if (snapshot.mode === next) return;
  snapshot = { on: snapshot.on, mode: next, full: snapshot.on && next === 'full' };
  writeStorage(PRIVACY_MODE_KEY, next);
  emit();
}

export function subscribePrivacy(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function usePrivacyState(): PrivacyState {
  return useSyncExternalStore(subscribePrivacy, getPrivacyState);
}

export function usePrivacy(): boolean {
  return usePrivacyState().on;
}

export function usePrivacyMode(): PrivacyMode {
  return usePrivacyState().mode;
}

export function isProjectPrivate(project: Pick<Project, 'privacyPublic'> | null | undefined): boolean {
  return !project?.privacyPublic;
}

/**
 * Returns the `data-private` level for a project name / path element:
 * - `'project'`: blurred whenever privacy mode is on (lightweight or full).
 * - `'full'`: kept readable in lightweight mode (project opted out), blurred in full privacy mode.
 */
export function projectPrivacyAttr(project: Pick<Project, 'privacyPublic'> | null | undefined): 'project' | 'full' {
  return isProjectPrivate(project) ? 'project' : 'full';
}

export function shouldMaskProject(
  privacy: Pick<PrivacyState, 'on' | 'full'>,
  project: Pick<Project, 'privacyPublic'> | null | undefined,
): boolean {
  return privacy.on && (privacy.full || isProjectPrivate(project));
}

export function looksLikeLocalPath(text: string | null | undefined): boolean {
  if (!text) return false;
  const s = text.trim();
  return /^(?:[A-Za-z]:[\\/]|\\\\|file:\/\/\/|\/(?:Users|home|var|tmp|opt|etc|mnt|Volumes|root|srv)\/)/i.test(s);
}
