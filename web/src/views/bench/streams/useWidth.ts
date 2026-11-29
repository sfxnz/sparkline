import { useLayoutEffect, useRef, useState } from 'react';

/** An element's content width, measured eagerly on layout and kept current by a ResizeObserver; `fallback` where there is none (tests). */
export function useWidth(fallback: number) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(typeof ResizeObserver === 'undefined' ? fallback : 0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const measure = (next: number) => {
      const rounded = Math.round(next);
      if (rounded > 0) setWidth((prev) => (prev === rounded ? prev : rounded));
    };
    // Measure eagerly before paint so SVG charts don't flash at 0px height (CLS).
    if (el.clientWidth > 0) measure(el.clientWidth);
    const ro = new ResizeObserver((entries) => {
      measure(entries[0]?.contentRect.width ?? el.clientWidth);
    });
    ro.observe(el);
    return () => { ro.disconnect(); };
  }, []);
  return [ref, width] as const;
}
