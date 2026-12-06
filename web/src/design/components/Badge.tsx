import type { ComponentPropsWithoutRef, ReactNode } from 'react';
import './Badge.css';

export type BadgeTone = 'ok' | 'warn' | 'crit' | 'stale' | 'setup' | 'neutral' | 'accent';
export type BadgeSize = 'sm' | 'md';

export interface BadgeProps extends Omit<ComponentPropsWithoutRef<'span'>, 'children'> {
  tone?: BadgeTone;
  size?: BadgeSize;
  dot?: boolean;
  children: ReactNode;
}

/** Compact status or metadata badge with logical inline padding and forced-colors border. */
export function Badge({ tone = 'neutral', size = 'md', dot = false, className, children, ...rest }: BadgeProps) {
  const toneClass = tone === 'neutral' || tone === 'accent' ? `ds-badge--${tone}` : `tone-${tone}`;
  return (
    <span
      {...rest}
      data-tone={tone}
      className={`ds-badge ds-badge--${size} ${toneClass}${className ? ` ${className}` : ''}`}
    >
      {dot ? <span className="ds-badge__dot" aria-hidden="true" /> : null}
      {children}
    </span>
  );
}
