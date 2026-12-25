import type { AgentKind } from '../../shared/protocol.ts';

// A launch whose response got lost may well have started. Its key is kept and sent again on the next
// attempt, so the server can recognise it even if that session has already finished.
interface PendingLaunch {
  key: string;
  agent: AgentKind | undefined; // undefined: the server's default
  force: boolean;
  at: number;
}

// Keys never expire under an open list, where a second click is always a retry. Opening the list or using
// a site's own button is a fresh decision, so keys left over from long before are dropped at that point.
const PENDING_TTL_MS = 10 * 60_000;
const pending = new Map<string, PendingLaunch>();

export function claimLaunch(row: string, agent: AgentKind | undefined, force: boolean, now = Date.now()): { key: string; force: boolean } {
  const prev = pending.get(row);
  const next: PendingLaunch = {
    key: prev?.key ?? `launch-${globalThis.crypto?.randomUUID?.() ?? `${now}-${Math.random().toString(36).slice(2, 12)}`}`,
    agent,
    force: force || (prev !== undefined && prev.agent === agent && prev.force),
    at: now,
  };
  pending.set(row, next);
  return { key: next.key, force: next.force };
}

/** Call with the error, or nothing on success. The key survives only while the outcome is unknown. */
export function settleLaunch(row: string, error?: unknown): void {
  if (error !== undefined) {
    const status = (error as { status?: number }).status;
    // No status: the request or its answer got lost. 502 and up: a proxy answered, not Shoal. 2xx: the body was cut off.
    if (status === undefined || status >= 502 || status < 300) return;
  }
  pending.delete(row);
}

export function dropStaleLaunchKeys(now = Date.now()): void {
  for (const [row, p] of pending) if (now - p.at >= PENDING_TTL_MS) pending.delete(row);
}

export function resetLaunchKeys(): void {
  pending.clear();
}
