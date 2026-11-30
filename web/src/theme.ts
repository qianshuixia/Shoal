import { useSyncExternalStore } from 'react';
import { setTerminalTheme } from './terms.ts';

export type UiTheme = 'midnight' | 'obsidian';

const THEME_KEY = 'wb.theme';
const listeners = new Set<() => void>();

function readStoredTheme(): UiTheme {
  try {
    return localStorage.getItem(THEME_KEY) === 'obsidian' ? 'obsidian' : 'midnight';
  } catch {
    return 'midnight';
  }
}

let currentTheme: UiTheme = readStoredTheme();

function applyDomTheme(theme: UiTheme): void {
  if (typeof document !== 'undefined') {
    if (theme === 'obsidian') document.documentElement.dataset.theme = 'obsidian';
    else delete document.documentElement.dataset.theme;
  }
  setTerminalTheme(theme);
}

export function initUiTheme(): UiTheme {
  currentTheme = readStoredTheme();
  applyDomTheme(currentTheme);
  return currentTheme;
}

export function getUiTheme(): UiTheme {
  return currentTheme;
}

export function setUiTheme(next: UiTheme): void {
  if (next === currentTheme) {
    applyDomTheme(next);
    return;
  }
  currentTheme = next;
  try {
    localStorage.setItem(THEME_KEY, next);
  } catch {
    // ignore storage errors
  }
  applyDomTheme(next);
  for (const fn of listeners) fn();
}

export function toggleUiTheme(): void {
  setUiTheme(currentTheme === 'midnight' ? 'obsidian' : 'midnight');
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function useUiTheme(): UiTheme {
  return useSyncExternalStore(subscribe, getUiTheme, getUiTheme);
}
