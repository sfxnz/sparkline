import './BrandMark.css';

export interface BrandMarkProps {
  size?: number;
  className?: string;
  /** Accessible name; when omitted the mark is decorative (aria-hidden). */
  label?: string;
}

/** Shared Sparkline rounded-square brand mark. */
export function BrandMark({ size = 28, className, label }: BrandMarkProps) {
  return (
    <span
      className={`ds-brandmark${className ? ` ${className}` : ''}`}
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      <svg viewBox="0 0 32 32" width={size} height={size} aria-hidden="true">
        <rect width="32" height="32" rx="9" fill="var(--accent-fill)" />
        <path
          d="M7 19.5h4l2.5-7 4 12 3-9 1.5 4H25"
          fill="none"
          stroke="#fff"
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </span>
  );
}
