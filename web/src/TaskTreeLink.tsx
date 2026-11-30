import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type { DelegationState } from '../../shared/protocol.ts';

export type BranchTone = 'live' | 'open' | 'needs' | 'failed' | 'closed';

export interface BranchTarget {
  key: string;
  y: number;
  xEnd: number;
  flowing: boolean;
  tone: BranchTone;
}

export interface FamilyLinkLayout {
  width: number;
  height: number;
  x0: number;
  y0: number;
  branches: BranchTarget[];
}

export interface TrunkSegment {
  yStart: number;
  yEnd: number;
  tone: BranchTone;
}

const BRANCH_RADIUS = 7;

const TONE_PRIORITY: Record<BranchTone, number> = {
  closed: 0,
  failed: 1,
  open: 2,
  needs: 3,
  live: 4,
};

export function isFlowingDelegationState(state: DelegationState | string | null | undefined): boolean {
  return state === 'working' || state === 'rework';
}

export function toneForChild(
  state: DelegationState | string | null | undefined,
  phase: string | null | undefined,
): BranchTone {
  if (isFlowingDelegationState(state)) return 'live';
  if (state === 'needs_you') return 'needs';
  if (state === 'failed') return 'failed';
  if (phase === 'archived' || state === 'accepted' || state === 'canceled') return 'closed';
  return 'open';
}

export function higherTone(a: BranchTone, b: BranchTone): BranchTone {
  return TONE_PRIORITY[a] >= TONE_PRIORITY[b] ? a : b;
}

// Continuous path from the bottom-center of the parent icon down the trunk, curving smoothly into one child branch.
export function buildBranchPath(
  x0: number,
  y0: number,
  xEnd: number,
  y: number,
  radius = BRANCH_RADIUS,
): { d: string; length: number; radius: number } {
  const dx = Math.max(0, xEnd - x0);
  const dy = Math.max(0, y - y0);
  const r = Math.min(radius, dx, dy);
  if (r <= 0.5) {
    return {
      d: `M ${x0} ${y0} L ${x0} ${y} L ${xEnd} ${y}`,
      length: dy + dx,
      radius: 0,
    };
  }
  const yTurn = y - r;
  const xTurn = x0 + r;
  const vLen = Math.max(0, yTurn - y0);
  const hLen = Math.max(0, xEnd - xTurn);
  const arcLen = (Math.PI / 2) * r;
  return {
    d: `M ${x0} ${y0} L ${x0} ${yTurn} A ${r} ${r} 0 0 0 ${xTurn} ${y} L ${xEnd} ${y}`,
    length: vLen + arcLen + hLen,
    radius: r,
  };
}

// Curved elbow alone, starting tangentially at (x0, y - r) so it never double-paints over the vertical trunk.
export function buildElbowPath(
  x0: number,
  y0: number,
  xEnd: number,
  y: number,
  radius = BRANCH_RADIUS,
): { d: string; yTurn: number } {
  const dx = Math.max(0, xEnd - x0);
  const dy = Math.max(0, y - y0);
  const r = Math.min(radius, dx, dy);
  if (r <= 0.5) {
    return { d: `M ${x0} ${y} L ${xEnd} ${y}`, yTurn: y };
  }
  const yTurn = y - r;
  const xTurn = x0 + r;
  return {
    d: `M ${x0} ${yTurn} A ${r} ${r} 0 0 0 ${xTurn} ${y} L ${xEnd} ${y}`,
    yTurn,
  };
}

// Non-overlapping vertical trunk intervals from y0 down to the last branch's curve start, each taking the highest tone
// among all branches reachable at or below it (live > needs > open > failed > closed).
export function buildTrunkSegments(
  x0: number,
  y0: number,
  branches: readonly BranchTarget[],
  radius = BRANCH_RADIUS,
): TrunkSegment[] {
  if (!branches.length) return [];
  const suffixTone: BranchTone[] = new Array(branches.length);
  suffixTone[branches.length - 1] = branches[branches.length - 1].tone;
  for (let i = branches.length - 2; i >= 0; i--) {
    suffixTone[i] = higherTone(branches[i].tone, suffixTone[i + 1]);
  }
  const raw: TrunkSegment[] = [];
  let cursor = y0;
  for (let i = 0; i < branches.length; i++) {
    const b = branches[i];
    const { yTurn } = buildElbowPath(x0, y0, b.xEnd, b.y, radius);
    if (yTurn > cursor) {
      raw.push({ yStart: cursor, yEnd: yTurn, tone: suffixTone[i] });
      cursor = yTurn;
    }
  }
  // Merge consecutive intervals with identical tone so there are zero interior seam joints.
  const merged: TrunkSegment[] = [];
  for (const seg of raw) {
    const prev = merged[merged.length - 1];
    if (prev && prev.tone === seg.tone && Math.abs(prev.yEnd - seg.yStart) < 0.01) {
      prev.yEnd = seg.yEnd;
    } else {
      merged.push({ ...seg });
    }
  }
  return merged;
}

function sameLayout(a: FamilyLinkLayout | null, b: FamilyLinkLayout | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.width !== b.width
    || a.height !== b.height
    || a.x0 !== b.x0
    || a.y0 !== b.y0
    || a.branches.length !== b.branches.length
  ) {
    return false;
  }
  for (let i = 0; i < a.branches.length; i++) {
    const x = a.branches[i];
    const y = b.branches[i];
    if (
      x.key !== y.key
      || x.y !== y.y
      || x.xEnd !== y.xEnd
      || x.flowing !== y.flowing
      || x.tone !== y.tone
    ) {
      return false;
    }
  }
  return true;
}

function measureFamily(el: HTMLElement): FamilyLinkLayout | null {
  const familyRect = el.getBoundingClientRect();
  if (familyRect.width <= 0 || familyRect.height <= 0) return null;
  const parentMark = el.querySelector<HTMLElement>(':scope > .task-row > .agent-mark');
  const kidsWrap = el.querySelector<HTMLElement>(':scope > .task-kids');
  if (!parentMark || !kidsWrap) return null;

  const markRect = parentMark.getBoundingClientRect();
  if (markRect.width <= 0 || markRect.height <= 0) return null;

  const x0 = Math.round(markRect.left + markRect.width / 2 - familyRect.left) + 0.5;
  // Start 1px tucked into the icon badge's bottom border so high-DPI scaling never shows a hairline gap.
  const y0 = Math.round(markRect.bottom - familyRect.top) - 0.5;

  const branches: BranchTarget[] = [];
  let idx = 0;
  for (const child of Array.from(kidsWrap.children)) {
    const node = child as HTMLElement;
    if (node.classList.contains('task-row')) {
      const glyph = node.querySelector<HTMLElement>('.row-glyph');
      const mark = node.querySelector<HTMLElement>('.agent-mark');
      // Read each rect at most once to avoid duplicate synchronous layout reads.
      const glyphRect = glyph?.getBoundingClientRect() ?? null;
      const markRectChild = mark?.getBoundingClientRect() ?? null;
      const rowRect = node.getBoundingClientRect();
      const targetRect = glyphRect ?? markRectChild ?? rowRect;
      if (targetRect.height <= 0) continue;
      const inPane = node.classList.contains('in-pane');
      let leadLeft = rowRect.left;
      if (markRectChild && markRectChild.width > 0) leadLeft = markRectChild.left;
      if (glyphRect && glyphRect.width > 0) leadLeft = Math.min(leadLeft, glyphRect.left);
      const y = Math.round(targetRect.top + targetRect.height / 2 - familyRect.top) + 0.5;
      // When the child row is open in a pane, plug straight into the card's left edge/swatch;
      // otherwise terminate cleanly 3px before the leftmost leading icon/glyph so the line never crosses it.
      const xEnd = inPane
        ? Math.max(x0 + 4, Math.round(rowRect.left - familyRect.left) + 0.5)
        : Math.max(x0 + 4, Math.round(leadLeft - familyRect.left) - 3);
      const delegState = node.dataset.delegationState ?? null;
      const phase = node.dataset.phase ?? null;
      branches.push({
        key: node.dataset.taskId || `row-${idx}`,
        y,
        xEnd,
        flowing: isFlowingDelegationState(delegState),
        tone: toneForChild(delegState, phase),
      });
    } else if (node.classList.contains('kids-toggle')) {
      const chev = node.querySelector<HTMLElement>('.kids-chev');
      const targetRect = (chev ?? node).getBoundingClientRect();
      if (targetRect.height <= 0) continue;
      const y = Math.round(targetRect.top + targetRect.height / 2 - familyRect.top) + 0.5;
      const xEnd = Math.max(x0 + 4, Math.round(targetRect.left - familyRect.left) - 2);
      branches.push({
        key: 'kids-toggle',
        y,
        xEnd,
        flowing: false,
        tone: 'closed',
      });
    }
    idx++;
  }
  if (!branches.length) return null;

  return {
    width: Math.ceil(familyRect.width),
    height: Math.ceil(familyRect.height),
    x0,
    y0,
    branches,
  };
}

// Wraps a main task row and its visible delegated children in one coordinate space, overlaying a continuous
// parent-to-child tree connector with GPU-composited flowing beams for running children and calm static rails for stopped ones.
export function TaskFamily({
  parentTaskId,
  stateSig,
  hasFlowing,
  children,
}: {
  parentTaskId: string;
  stateSig: string;
  hasFlowing: boolean;
  children: ReactNode;
}) {
  const familyRef = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<FamilyLinkLayout | null>(null);

  // Measure synchronously when tree membership/state changes.
  useLayoutEffect(() => {
    const el = familyRef.current;
    if (!el) return;
    const next = measureFamily(el);
    setLayout((prev) => (sameLayout(prev, next) ? prev : next));
  }, [stateSig]);

  // Keep a single ResizeObserver across the component's lifetime and coalesce bursts via rAF.
  useEffect(() => {
    const el = familyRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let rafId = 0;
    const scheduleSync = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        const cur = familyRef.current;
        if (!cur) return;
        const next = measureFamily(cur);
        setLayout((prev) => (sameLayout(prev, next) ? prev : next));
      });
    };
    const ro = new ResizeObserver(scheduleSync);
    ro.observe(el);
    const parentRow = el.querySelector<HTMLElement>(':scope > .task-row');
    const kidsWrap = el.querySelector<HTMLElement>(':scope > .task-kids');
    if (parentRow) ro.observe(parentRow);
    if (kidsWrap) ro.observe(kidsWrap);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      ro.disconnect();
    };
  }, []);

  const segments = layout ? buildTrunkSegments(layout.x0, layout.y0, layout.branches) : [];
  const rootTone: BranchTone = segments[0]?.tone ?? layout?.branches[0]?.tone ?? 'open';
  const flowingBranches = layout ? layout.branches.filter((b) => b.flowing) : [];

  return (
    <div
      ref={familyRef}
      className={`task-family ${hasFlowing ? 'is-flowing' : ''}`}
      data-testid="task-family"
      data-parent-task-id={parentTaskId}
      data-flowing={hasFlowing ? 'true' : 'false'}
    >
      {children}
      {layout && (
        <div
          className="deleg-link-layer"
          data-testid="delegation-links"
          data-flowing={flowingBranches.length > 0 ? 'true' : 'false'}
          style={{ width: layout.width, height: layout.height }}
          aria-hidden="true"
        >
          {/* Static SVG rail: painted once per layout change, zero per-frame main-thread SVG repaints. */}
          <svg
            className="deleg-link-svg"
            width={layout.width}
            height={layout.height}
            viewBox={`0 0 ${layout.width} ${layout.height}`}
            fill="none"
          >
            <g className="deleg-rail-base">
              {segments.map((seg, i) => (
                <line
                  key={`trunk-${i}`}
                  className={`deleg-rail-stroke tone-${seg.tone}`}
                  x1={layout.x0}
                  y1={seg.yStart}
                  x2={layout.x0}
                  y2={seg.yEnd}
                />
              ))}
              {layout.branches.map((b) => {
                const { d } = buildElbowPath(layout.x0, layout.y0, b.xEnd, b.y);
                return (
                  <path
                    key={`elbow-${b.key}`}
                    className={`deleg-rail-stroke deleg-elbow-stroke tone-${b.tone}`}
                    data-testid="delegation-branch"
                    data-child-key={b.key}
                    data-flowing={b.flowing ? 'true' : 'false'}
                    data-tone={b.tone}
                    d={d}
                  />
                );
              })}
            </g>
            <circle
              className={`deleg-origin-dot tone-${rootTone}`}
              cx={layout.x0}
              cy={layout.y0 + 0.5}
              r={flowingBranches.length > 0 ? 2.1 : 1.65}
            />
          </svg>

          {/* GPU-composited flowing comet layer: mounted ONLY for actively running children (working / rework). */}
          {flowingBranches.length > 0 && (
            <div className="deleg-flow-layer" data-testid="delegation-flow-layer">
              <span
                className="deleg-origin-halo"
                style={{ left: layout.x0, top: layout.y0 + 0.5 }}
              />
              {flowingBranches.map((b, activeIdx) => {
                const { d, length } = buildBranchPath(layout.x0, layout.y0, b.xEnd, b.y);
                const L = Math.max(24, Math.ceil(length));
                const cometLen = Math.min(11, Math.max(8, Math.round(L * 0.14)));
                const duration = Math.min(2.2, Math.max(1.45, 1.15 + L * 0.0055));
                const delay = -(activeIdx * 0.55);
                const cometStyle = {
                  width: `${cometLen}px`,
                  offsetPath: `path("${d}")`,
                  animationDuration: `${duration.toFixed(2)}s`,
                  animationDelay: `${delay.toFixed(2)}s`,
                } as CSSProperties;

                return (
                  <div
                    key={`flow-${b.key}`}
                    className="deleg-flow-branch"
                    data-testid="delegation-flow"
                    data-child-key={b.key}
                  >
                    <span className="deleg-flow-comet deleg-flow-core" style={cometStyle} />
                    <span className="deleg-tip-dot" style={{ left: b.xEnd, top: b.y }} />
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
