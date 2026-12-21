import { useEffect, useRef, useState } from 'react';

export interface ShoalMarkProps {
  size?: number;
  className?: string;
  /** Eye cell state: 'void' = negative space, 'signal' = amber alert, 'accent' = sky-blue accent */
  eye?: 'void' | 'signal' | 'accent';
  disconnected?: boolean;
  interactive?: boolean;
  /** Incrementing value (e.g. needsYou count) triggers a single subtle swim when it increases */
  pulseKey?: number;
}

/**
 * Shoal brand mark — "Cell School" (8x5 rounded terminal-cell fish).
 * Each cell represents an Agent moving in formation; the negative-space eye cell represents the user.
 */
export function ShoalMark({
  size = 18,
  className = '',
  eye = 'void',
  disconnected = false,
  interactive = false,
  pulseKey,
}: ShoalMarkProps) {
  const [swimming, setSwimming] = useState(false);
  const prevPulseRef = useRef<number | undefined>(pulseKey);

  useEffect(() => {
    if (!interactive || pulseKey === undefined) {
      prevPulseRef.current = pulseKey;
      return;
    }
    const prev = prevPulseRef.current;
    prevPulseRef.current = pulseKey;
    if (prev !== undefined && pulseKey > prev) {
      setSwimming(true);
    }
  }, [interactive, pulseKey]);

  return (
    <svg
      className={`shoal-mark ${swimming ? 'is-swimming' : ''} ${disconnected ? 'is-disconnected' : ''} ${className}`.trim()}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      onMouseEnter={interactive ? () => setSwimming(true) : undefined}
      onAnimationEnd={interactive ? () => setSwimming(false) : undefined}
    >
      <rect x="9.6" y="4.5" width="2.3" height="2.3" rx=".5" />
      <rect x="12.5" y="4.5" width="2.3" height="2.3" rx=".5" />
      <rect x="15.4" y="4.5" width="2.3" height="2.3" rx=".5" />
      <rect x=".9" y="7.4" width="2.3" height="2.3" rx=".5" />
      <rect x="6.7" y="7.4" width="2.3" height="2.3" rx=".5" />
      <rect x="9.6" y="7.4" width="2.3" height="2.3" rx=".5" />
      <rect x="12.5" y="7.4" width="2.3" height="2.3" rx=".5" />
      {eye !== 'void' && (
        <rect
          className={`shoal-mark-eye is-${eye}`}
          x="15.4"
          y="7.4"
          width="2.3"
          height="2.3"
          rx=".5"
        />
      )}
      <rect x="18.3" y="7.4" width="2.3" height="2.3" rx=".5" />
      <rect x="3.8" y="10.3" width="2.3" height="2.3" rx=".5" />
      <rect x="6.7" y="10.3" width="2.3" height="2.3" rx=".5" />
      <rect x="9.6" y="10.3" width="2.3" height="2.3" rx=".5" />
      <rect x="12.5" y="10.3" width="2.3" height="2.3" rx=".5" />
      <rect x="15.4" y="10.3" width="2.3" height="2.3" rx=".5" />
      <rect x="18.3" y="10.3" width="2.3" height="2.3" rx=".5" />
      <rect x="21.2" y="10.3" width="2.3" height="2.3" rx=".5" />
      <rect x=".9" y="13.2" width="2.3" height="2.3" rx=".5" />
      <rect x="6.7" y="13.2" width="2.3" height="2.3" rx=".5" />
      <rect x="9.6" y="13.2" width="2.3" height="2.3" rx=".5" />
      <rect x="12.5" y="13.2" width="2.3" height="2.3" rx=".5" />
      <rect x="15.4" y="13.2" width="2.3" height="2.3" rx=".5" />
      <rect x="18.3" y="13.2" width="2.3" height="2.3" rx=".5" />
      <rect x="9.6" y="16.1" width="2.3" height="2.3" rx=".5" />
      <rect x="12.5" y="16.1" width="2.3" height="2.3" rx=".5" />
      <rect x="15.4" y="16.1" width="2.3" height="2.3" rx=".5" />
    </svg>
  );
}
