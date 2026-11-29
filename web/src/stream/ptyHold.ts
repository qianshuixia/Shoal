import type { PtyLiveExtract, PtyLiveSubagent } from '../../../shared/ptyLive.ts';

export interface PtyLiveHoldBuffer {
  push(raw: PtyLiveExtract | null): PtyLiveExtract | null;
  clearAnswer(): void;
  dispose(): void;
}

export function samePtyLiveExtract(a: PtyLiveExtract | null, b: PtyLiveExtract | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.answerText !== b.answerText ||
    a.thinkingText !== b.thinkingText ||
    a.spinnerText !== b.spinnerText
  ) {
    return false;
  }
  const as = a.subagents;
  const bs = b.subagents;
  if (as === bs) return true;
  if (!as || !bs || as.length !== bs.length) return false;
  for (let i = 0; i < as.length; i++) {
    if (
      as[i].kind !== bs[i].kind ||
      as[i].name !== bs[i].name ||
      as[i].role !== bs[i].role ||
      as[i].model !== bs[i].model ||
      as[i].summary !== bs[i].summary ||
      as[i].elapsedText !== bs[i].elapsedText ||
      as[i].status !== bs[i].status
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Holds live PTY `answerText`, `thinkingText`, and `subagents` independently across transient
 * blank/mid-redraw ConPTY frames so neither `LiveTail` nor `DockTray` collapses and re-mounts.
 */
export function createPtyLiveHoldBuffer(
  holdMs: number,
  onExpire: (merged: PtyLiveExtract | null) => void,
): PtyLiveHoldBuffer {
  let latest: PtyLiveExtract | null = null;
  let heldAnswer: string | undefined;
  let heldThinking: string | undefined;
  let heldSubagents: PtyLiveSubagent[] | undefined;
  let answerTimer: ReturnType<typeof setTimeout> | undefined;
  let thinkingTimer: ReturnType<typeof setTimeout> | undefined;
  let subagentsTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const buildMerged = (raw: PtyLiveExtract | null): PtyLiveExtract | null => {
    const answerText = raw?.answerText ?? heldAnswer;
    const thinkingText = raw?.thinkingText ?? heldThinking;
    const spinnerText = raw?.spinnerText;
    const subagents = raw?.subagents?.length ? raw.subagents : heldSubagents;
    if (!answerText && !thinkingText && !spinnerText && !subagents) return null;
    return {
      ...(thinkingText ? { thinkingText } : {}),
      ...(answerText ? { answerText } : {}),
      ...(spinnerText ? { spinnerText } : {}),
      ...(subagents ? { subagents } : {}),
    };
  };

  return {
    push(raw: PtyLiveExtract | null): PtyLiveExtract | null {
      latest = raw;

      if (raw?.answerText) {
        if (answerTimer !== undefined) { clearTimeout(answerTimer); answerTimer = undefined; }
        heldAnswer = raw.answerText;
      } else if (heldAnswer && answerTimer === undefined) {
        answerTimer = setTimeout(() => {
          answerTimer = undefined;
          if (disposed) return;
          heldAnswer = latest?.answerText || undefined;
          onExpire(buildMerged(latest));
        }, holdMs);
      }

      if (raw?.thinkingText) {
        if (thinkingTimer !== undefined) { clearTimeout(thinkingTimer); thinkingTimer = undefined; }
        heldThinking = raw.thinkingText;
      } else if (heldThinking && thinkingTimer === undefined) {
        thinkingTimer = setTimeout(() => {
          thinkingTimer = undefined;
          if (disposed) return;
          heldThinking = latest?.thinkingText || undefined;
          onExpire(buildMerged(latest));
        }, holdMs);
      }

      if (raw?.subagents?.length) {
        if (subagentsTimer !== undefined) { clearTimeout(subagentsTimer); subagentsTimer = undefined; }
        heldSubagents = raw.subagents;
      } else if (heldSubagents && subagentsTimer === undefined) {
        subagentsTimer = setTimeout(() => {
          subagentsTimer = undefined;
          if (disposed) return;
          heldSubagents = latest?.subagents?.length ? latest.subagents : undefined;
          onExpire(buildMerged(latest));
        }, holdMs);
      }

      return buildMerged(raw);
    },

    clearAnswer() {
      if (answerTimer !== undefined) { clearTimeout(answerTimer); answerTimer = undefined; }
      heldAnswer = undefined;
    },

    dispose() {
      disposed = true;
      if (answerTimer !== undefined) { clearTimeout(answerTimer); answerTimer = undefined; }
      if (thinkingTimer !== undefined) { clearTimeout(thinkingTimer); thinkingTimer = undefined; }
      if (subagentsTimer !== undefined) { clearTimeout(subagentsTimer); subagentsTimer = undefined; }
      heldAnswer = undefined;
      heldThinking = undefined;
      heldSubagents = undefined;
      latest = null;
    },
  };
}
