import type { CSSProperties } from 'react';
import './Skeleton.css';

interface Props {
  width?: number | string;
  height?: number | string;
  radius?: number | string;
  className?: string;
  style?: CSSProperties;
}

/** Placeholder block with exact dimensions so the loaded layout does not shift. Decorative: hidden from AT
 *  (wrap loading regions with aria-busy instead). Shimmer stops under reduced motion. */
export function Skeleton({ width = '100%', height = '0.875rem', radius = '0.375rem', className, style }: Props) {
  return (
    <span
      aria-hidden="true"
      className={`skeleton${className ? ` ${className}` : ''}`}
      style={{ width, height, borderRadius: radius, ...style }}
    />
  );
}
