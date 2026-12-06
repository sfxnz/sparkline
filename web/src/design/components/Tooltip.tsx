import {
  cloneElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
} from 'react';
import './Tooltip.css';

export const TOOLTIP_CLOSE_GRACE_MS = 120;

interface Props {
  content: ReactNode;
  /** A single focusable element. */
  children: ReactElement<{ 'aria-describedby'?: string }>;
  placement?: 'top' | 'bottom';
  delay?: number;
}

/** Shows on hover (after a short delay), keyboard focus, and coarse-pointer tap; Escape dismisses.
 *  Hoverable per WCAG 1.4.13 via pointer-events: auto, 8px hover bridge, and close grace timer. */
export function Tooltip({ content, children, placement = 'top', delay = 350 }: Props) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const anchorRef = useRef<HTMLSpanElement>(null);
  const bubble = useRef<HTMLSpanElement>(null);
  const lastPointerType = useRef<string>('');

  const clearOpenTimer = useCallback(() => {
    if (openTimer.current !== null) {
      clearTimeout(openTimer.current);
      openTimer.current = null;
    }
  }, []);

  const clearCloseTimer = useCallback(() => {
    if (closeTimer.current !== null) {
      clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  }, []);

  const clearTimers = useCallback(() => {
    clearOpenTimer();
    clearCloseTimer();
  }, [clearOpenTimer, clearCloseTimer]);

  const hideImmediate = useCallback(() => {
    clearTimers();
    setOpen(false);
  }, [clearTimers]);

  // Measure and clamp/flip inside the viewport, sticky .toolbar, and clipping ancestors lazily while open.
  useLayoutEffect(() => {
    const el = bubble.current;
    if (!open || !el) return;
    const fit = () => {
      const anchor = anchorRef.current;
      if (!anchor) return;
      const margin = 8;
      const gap = 8;
      const ar = anchor.getBoundingClientRect();
      const er = el.getBoundingClientRect();

      let topBound = margin;
      const toolbar = document.querySelector<HTMLElement>('.toolbar');
      if (toolbar) {
        const tbPos = getComputedStyle(toolbar).position;
        if (tbPos === 'sticky' || tbPos === 'fixed') {
          const tbr = toolbar.getBoundingClientRect();
          if (tbr.bottom > 0 && tbr.top <= margin) {
            topBound = Math.max(topBound, tbr.bottom + margin);
          }
        }
      }
      const vh = document.documentElement.clientHeight || window.innerHeight;
      const bottomBound = vh - margin;
      const fitsTop = ar.top - gap - er.height >= topBound;
      const fitsBottom = ar.bottom + gap + er.height <= bottomBound;
      let nextPlacement: 'top' | 'bottom' = placement;
      if (placement === 'top' && !fitsTop && fitsBottom) nextPlacement = 'bottom';
      else if (placement === 'bottom' && !fitsBottom && fitsTop) nextPlacement = 'top';
      el.dataset.placement = nextPlacement;

      const cur = parseFloat(el.style.getPropertyValue('--tt-shift')) || 0;
      const r = el.getBoundingClientRect();
      let lo = margin;
      let hi = (document.documentElement.clientWidth || window.innerWidth) - margin;
      for (let p = el.parentElement; p; p = p.parentElement) {
        if (getComputedStyle(p).overflowX === 'visible') continue;
        const b = p.getBoundingClientRect();
        lo = Math.max(lo, b.left + margin);
        hi = Math.min(hi, b.right - margin);
      }
      let shift = 0;
      if (r.right - cur > hi) shift = hi - (r.right - cur);
      if (r.left - cur + shift < lo) shift = lo - (r.left - cur);
      if (Math.round(shift) !== Math.round(cur)) el.style.setProperty('--tt-shift', `${Math.round(shift)}px`);
    };
    fit();
    window.addEventListener('resize', fit);
    window.addEventListener('scroll', fit, true);
    return () => {
      window.removeEventListener('resize', fit);
      window.removeEventListener('scroll', fit, true);
    };
  }, [open, placement]);

  const onPointerEnter = (e: PointerEvent) => {
    if (e.pointerType !== 'mouse') return;
    clearCloseTimer();
    if (open) return;
    clearOpenTimer();
    openTimer.current = setTimeout(() => {
      openTimer.current = null;
      setOpen(true);
    }, delay);
  };

  const onPointerLeave = (e: PointerEvent) => {
    if (e.pointerType !== 'mouse') return;
    clearOpenTimer();
    clearCloseTimer();
    closeTimer.current = setTimeout(() => {
      closeTimer.current = null;
      setOpen(false);
    }, TOOLTIP_CLOSE_GRACE_MS);
  };

  const onPointerDown = (e: PointerEvent) => {
    lastPointerType.current = e.pointerType;
  };

  const onClick = (e: MouseEvent) => {
    if (bubble.current?.contains(e.target as Node)) return;
    const pt = lastPointerType.current;
    if (pt === 'touch' || pt === 'pen') {
      clearTimers();
      setOpen((v) => !v);
    }
  };

  const onFocus = () => {
    const pt = lastPointerType.current;
    if (pt === 'touch' || pt === 'pen') return;
    clearTimers();
    setOpen(true);
  };

  const onBlur = (e: FocusEvent<HTMLSpanElement>) => {
    if (!anchorRef.current?.contains(e.relatedTarget)) {
      hideImmediate();
    }
  };

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      lastPointerType.current = '';
      if (e.key === 'Escape') {
        e.stopPropagation();
        hideImmediate();
      }
    };
    const onOutsidePointerDown = (e: globalThis.PointerEvent) => {
      if (!anchorRef.current?.contains(e.target as Node)) {
        hideImmediate();
      }
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onOutsidePointerDown, true);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onOutsidePointerDown, true);
    };
  }, [open, hideImmediate]);

  useEffect(() => () => {
    clearTimers();
  }, [clearTimers]);

  const describedBy = [children.props['aria-describedby'], id].filter(Boolean).join(' ');

  return (
    // Hover/focus listeners sit on the wrapper (focus events bubble in React); the child stays the focus target.
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions, jsx-a11y/click-events-have-key-events
    <span
      ref={anchorRef}
      className="tooltip-anchor"
      onPointerDown={onPointerDown}
      onClick={onClick}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onFocus={onFocus}
      onBlur={onBlur}
    >
      {cloneElement(children, { 'aria-describedby': describedBy })}
      <span
        ref={bubble}
        id={id}
        role="tooltip"
        className="tooltip"
        data-placement={placement}
        data-open={open || undefined}
        onPointerEnter={(e) => {
          if (e.pointerType === 'mouse') clearCloseTimer();
        }}
      >
        {content}
      </span>
    </span>
  );
}
