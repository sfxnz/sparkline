// "Cores now": one compact cell per core (utilisation + current clock), grouped like the heatmap.
// Uses ONE node-level live subscription (not 2 * N_cores), memoised cells, roving tabindex with clamped active
// index, and ArrowUp/ArrowDown navigation by the visual grid's column count.
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Tooltip } from '../../../design/components/Tooltip';
import type { CoreLayout } from '../../../lib/cores';
import { formatFreq } from '../../../lib/format';
import type { CoreInfo } from '../../../lib/types';
import type { LiveStore } from '../../../store/live';
import { lastKnown, useLiveDerived } from '../../shared/live';
import { groupDetail } from './cores';

interface CoreReading {
  util: number | null;
  mhz: number | null;
}

const sameReadings = (a: readonly CoreReading[], b: readonly CoreReading[]) =>
  a.length === b.length && a.every((x, i) => {
    const y = b[i];
    return y !== undefined && x.util === y.util && x.mhz === y.mhz;
  });

function roundStep(v: number | null, step: number): number | null {
  return v === null ? null : Math.round(v / step) * step;
}

/** Measure visual columns in the grid holding `el` (falls back to 1 when unmeasured, e.g. in jsdom). */
function columnsInList(el: HTMLElement | null): number {
  const list = el?.closest('ul');
  if (!list) return 1;
  const cols = getComputedStyle(list).gridTemplateColumns.trim().split(/\s+/).filter(Boolean).length;
  if (cols > 1) return cols;
  // Fallback: count items sharing the first row's offsetTop
  const items = Array.from(list.children) as HTMLElement[];
  if (items.length < 2) return 1;
  const top = items[0]?.offsetTop ?? 0;
  let count = 0;
  for (const item of items) {
    if (item.offsetTop === top) count++;
    else break;
  }
  return Math.max(1, count);
}

export function CoreGrid({ node, layout }: { node: string; layout: CoreLayout }) {
  const { groups } = layout;
  const flat = useMemo(() => groups.flatMap((g) => g.cores), [groups]);
  const ids = useMemo(() => flat.map((c) => c.id).join(' '), [flat]);
  const [active, setActive] = useState(0);
  const clampedActive = flat.length > 0 ? Math.min(active, flat.length - 1) : 0;
  const refs = useRef<(HTMLSpanElement | null)[]>([]);
  const root = useRef<HTMLDivElement>(null);

  // Single node-level subscription for all cores (avoids 2 * N_cores store subscriptions on high-core hosts).
  const readAll = useCallback(
    (st: LiveStore): CoreReading[] =>
      flat.map((c) => ({
        util: roundStep(lastKnown(st, node, `cpu.core${c.id}.util`)?.value ?? null, 1),
        mhz: roundStep(lastKnown(st, node, `cpu.core${c.id}.mhz`)?.value ?? null, 10),
      })),
    [flat, node],
  );
  const readings = useLiveDerived(node, readAll, sameReadings);

  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    let cancelled = false;
    const reserveWidestId = () => {
      if (cancelled || !el.isConnected) return;
      el.style.removeProperty('--widest-core-id');
      const widths = Array.from(el.querySelectorAll('.nb-core__id'), (id) => id.getBoundingClientRect().width);
      el.style.setProperty('--widest-core-id', `${Math.max(0, ...widths)}px`);
    };
    reserveWidestId();
    if (typeof document !== 'undefined' && 'fonts' in document) {
      void document.fonts.ready.then(reserveWidestId);
    }
    return () => { cancelled = true; };
  }, [ids]);

  const registerRef = useCallback((i: number, el: HTMLSpanElement | null) => {
    refs.current[i] = el;
  }, []);

  const onKeyDown = useCallback(
    (e: KeyboardEvent) => {
      const last = flat.length - 1;
      if (last < 0) return;
      const cur = Math.min(clampedActive, last);
      const step = e.key === 'ArrowDown' || e.key === 'ArrowUp' ? columnsInList(refs.current[cur] ?? null) : 1;
      const next =
        e.key === 'ArrowRight' ? Math.min(last, cur + 1)
        : e.key === 'ArrowLeft' ? Math.max(0, cur - 1)
        : e.key === 'ArrowDown' ? Math.min(last, cur + step)
        : e.key === 'ArrowUp' ? Math.max(0, cur - step)
        : e.key === 'Home' ? 0
        : e.key === 'End' ? last
        : null;
      if (next === null) return;
      e.preventDefault();
      setActive(next);
      refs.current[next]?.focus();
    },
    [flat.length, clampedActive],
  );

  let index = 0;
  return (
    <div className="nb-cores" ref={root}>
      {groups.map((g) => (
        <section key={g.kind} className="nb-cores__group" aria-label={g.label}>
          <h3 className="nb-cores__head">
            <span className="nb-cores__name">{g.name}</span>
            <span className="nb-cores__detail">{groupDetail(layout, g)}</span>
          </h3>
          <ul className="nb-cores__cells">
            {g.cores.map((c) => {
              const i = index++;
              const r = readings[i];
              return (
                <CoreCell
                  key={c.id}
                  core={c}
                  util={r?.util ?? null}
                  mhz={r?.mhz ?? null}
                  focusable={i === clampedActive}
                  index={i}
                  onFocusIndex={setActive}
                  onKeyDown={onKeyDown}
                  registerRef={registerRef}
                />
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}

interface CellProps {
  core: CoreInfo;
  util: number | null;
  mhz: number | null;
  focusable: boolean;
  index: number;
  onFocusIndex: (i: number) => void;
  onKeyDown: (e: KeyboardEvent) => void;
  registerRef: (i: number, el: HTMLSpanElement | null) => void;
}

const CoreCell = memo(function CoreCell({ core, util, mhz, focusable, index, onFocusIndex, onKeyDown, registerRef }: CellProps) {
  const utilText = util === null ? '—' : `${util}%`;
  const ghz = mhz === null ? '—' : (mhz / 1000).toFixed(2);
  const max = core.max_mhz ? ` of ${formatFreq(core.max_mhz)} max` : '';
  const tip = `Core ${core.id}${core.model ? ` · ${core.model}` : ''}: ${util === null ? 'no data' : `${util}% busy`}, ${mhz === null ? 'clock unknown' : `${formatFreq(mhz)}${max}`}`;
  return (
    <li className="nb-core">
      <Tooltip content={tip} delay={200}>
        {/* A focusable image (roving tabindex) so the tooltip is keyboard reachable; arrows move between cores. */}
        {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions */}
        <span
          ref={(el) => { registerRef(index, el); }}
          className="nb-core__cell"
          role="img"
          aria-label={tip}
          // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
          tabIndex={focusable ? 0 : -1}
          onFocus={() => { onFocusIndex(index); }}
          onKeyDown={onKeyDown}
        >
          <span className="nb-core__id" aria-hidden="true">{core.id}</span>
          <span className="nb-core__util num" aria-hidden="true">{utilText}</span>
          <span className="nb-core__ghz num" aria-hidden="true">{ghz}<span className="nb-core__unit"> GHz</span></span>
          <span className="nb-core__bar" aria-hidden="true">
            <span className="nb-core__fill" style={{ transform: `scaleX(${(util ?? 0) / 100})` }} />
          </span>
        </span>
      </Tooltip>
    </li>
  );
});
