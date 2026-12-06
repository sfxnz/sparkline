// The scenario board: every scenario of the run as a small tile, grouped by category (A to P) with each category's
// score so far. Tiles are buttons sharing ONE board-level floating tooltip (title, verdict, the evaluator's summary);
// a finished one opens the scenario dialog. The whole board is one tab stop: arrow keys move between tiles (up and
// down jump category). Over several trials each tile also shows the scenario's verdict in every trial so far, as pips.
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent, type PointerEvent } from 'react';
import { Skeleton } from '../../../design/components/Skeleton';
import '../../../design/components/Tooltip.css';
import { formatSeconds, historyText, isOutcome, scenarioNumber, STATUS_LOOK, type BoardGroup, type Tile, type TrialPoints } from './model';
import { CategoryTag, HistoryPips, StatusGlyph } from './parts';

interface Props {
  groups: readonly BoardGroup[];
  /** The evaluator's summary per finished scenario, for the tooltips. */
  summaries: ReadonlyMap<string, string>;
  onOpen: (id: string) => void;
  /** The scenario that finished last (its tile settles in with a small pop). */
  latest?: string;
  /** Lay categories out in two columns when there is room (the board is the page's width). */
  wide?: boolean;
  /** Trials in the run: over 1, tiles show each trial's verdict. */
  trials?: number;
  label: string;
}

const TOOLTIP_DELAY_MS = 350;

interface ActiveTip {
  id: string;
  x: number;
  y: number;
}

export function Board({ groups, summaries, onOpen, latest, wide, trials = 1, label }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const tipRef = useRef<HTMLSpanElement>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoveredIdRef = useRef<string | null>(null);
  const hint = useId();
  const tipId = useId();
  const [stop, setStop] = useState<string | null>(null);
  const [activeTip, setActiveTip] = useState<ActiveTip | null>(null);

  const ids = useMemo(() => groups.flatMap((g) => g.tiles.map((t) => t.id)), [groups]);
  const tilesById = useMemo(() => {
    const map = new Map<string, Tile>();
    for (const g of groups) for (const t of g.tiles) map.set(t.id, t);
    return map;
  }, [groups]);
  const tabStop = stop !== null && ids.includes(stop) ? stop : ids[0];

  const clearTimer = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const hideTip = useCallback(() => {
    clearTimer();
    hoveredIdRef.current = null;
    setActiveTip(null);
  }, [clearTimer]);

  const showTipFor = useCallback((id: string, btn: HTMLElement) => {
    const board = ref.current;
    if (!board) return;
    const br = board.getBoundingClientRect();
    const tr = btn.getBoundingClientRect();
    setActiveTip({
      id,
      x: tr.left - br.left + tr.width / 2,
      y: tr.top - br.top - 8,
    });
  }, []);

  // Clamp the single floating tooltip inside the viewport / clipping ancestors ONLY while open.
  useLayoutEffect(() => {
    if (!activeTip) return;
    const el = tipRef.current;
    if (!el) return;
    const fit = () => {
      const cur = parseFloat(el.style.getPropertyValue('--tt-shift')) || 0;
      const r = el.getBoundingClientRect();
      const margin = 8;
      let lo = margin;
      let hi = document.documentElement.clientWidth - margin;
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
    return () => { window.removeEventListener('resize', fit); };
  }, [activeTip]);

  useEffect(() => {
    if (!activeTip) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        hideTip();
      }
    };
    const onDown = (e: globalThis.PointerEvent) => {
      if (e.pointerType === 'mouse') return;
      if (e.target instanceof Node && ref.current?.contains(e.target)) {
        const btn = e.target instanceof HTMLElement ? e.target.closest('[data-id]') : null;
        if (btn) return;
      }
      hideTip();
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onDown);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onDown);
    };
  }, [activeTip, hideTip]);

  useEffect(() => clearTimer, [clearTimer]);

  const onInspect = useCallback((id: string, btn: HTMLElement) => {
    clearTimer();
    setActiveTip((cur) => {
      if (cur?.id === id) return null;
      const board = ref.current;
      if (!board) return null;
      const br = board.getBoundingClientRect();
      const tr = btn.getBoundingClientRect();
      return { id, x: tr.left - br.left + tr.width / 2, y: tr.top - br.top - 8 };
    });
  }, [clearTimer]);

  const focus = (id: string | undefined) => {
    if (id) ref.current?.querySelector<HTMLButtonElement>(`[data-id="${CSS.escape(id)}"]`)?.focus();
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const id = e.target instanceof HTMLElement ? e.target.dataset.id : undefined;
    const gi = groups.findIndex((g) => g.tiles.some((t) => t.id === id));
    const group = groups[gi];
    if (!id || !group) return;
    const ti = group.tiles.findIndex((t) => t.id === id);
    const i = ids.indexOf(id);
    const vertical = (d: number) => {
      const g = groups[gi + d];
      return g ? g.tiles[Math.min(ti, g.tiles.length - 1)]?.id : undefined;
    };
    const next =
      e.key === 'ArrowRight' ? ids[i + 1]
      : e.key === 'ArrowLeft' ? ids[i - 1]
      : e.key === 'ArrowDown' ? vertical(1)
      : e.key === 'ArrowUp' ? vertical(-1)
      : e.key === 'Home' ? ids[0]
      : e.key === 'End' ? ids.at(-1)
      : null;
    if (next === null) return;
    e.preventDefault();
    focus(next);
  };
  const onFocus = (e: FocusEvent) => {
    const btn = e.target instanceof HTMLElement ? e.target.closest<HTMLButtonElement>('[data-id]') : null;
    if (!btn) return;
    const id = btn.dataset.id;
    if (!id) return;
    setStop(id);
    clearTimer();
    showTipFor(id, btn);
  };
  const onBlur = (e: FocusEvent) => {
    if (!ref.current?.contains(e.relatedTarget)) hideTip();
  };
  const onPointerOver = (e: PointerEvent) => {
    if (e.pointerType !== 'mouse') return;
    const btn = e.target instanceof HTMLElement ? e.target.closest<HTMLButtonElement>('[data-id]') : null;
    if (!btn) return;
    const id = btn.dataset.id;
    if (!id) return;
    if (hoveredIdRef.current === id) return;
    hoveredIdRef.current = id;
    clearTimer();
    timerRef.current = setTimeout(() => { showTipFor(id, btn); }, TOOLTIP_DELAY_MS);
  };
  const onPointerOut = (e: PointerEvent) => {
    if (e.pointerType !== 'mouse') return;
    const leaving = e.target instanceof HTMLElement ? e.target.closest<HTMLButtonElement>('[data-id]') : null;
    if (!leaving) return;
    const entering = e.relatedTarget instanceof HTMLElement ? e.relatedTarget.closest<HTMLButtonElement>('[data-id]') : null;
    if (entering === leaving) return;
    hideTip();
  };

  const activeTile = activeTip ? tilesById.get(activeTip.id) : undefined;

  return (
    // Keyboard handling & delegated hover/focus tooltip for the tile buttons inside.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <div
      ref={ref}
      className={`te-board${wide ? ' te-board--wide' : ''}${trials > 1 ? ' te-board--trials' : ''}`}
      role="group"
      aria-label={label}
      aria-describedby={hint}
      onKeyDown={onKeyDown}
      onFocus={onFocus}
      onBlur={onBlur}
      onPointerOver={onPointerOver}
      onPointerOut={onPointerOut}
      onPointerLeave={hideTip}
    >
      <p id={hint} className="visually-hidden">Arrow keys move between scenarios; Enter opens a finished one.</p>
      {groups.map((g) => (
        <div key={g.cat} className="te-cat" role="group" aria-label={`${g.cat} · ${g.label || 'Other'}: ${g.percent === null ? '' : `${g.percent}%, `}${g.done} of ${g.tiles.length} done`}>
          <div className="te-cat__head" aria-hidden="true">
            <CategoryTag cat={g.cat} />
            <span className="te-cat__label">{g.label || 'Other'}</span>
            <span className="te-cat__meta num">
              {g.percent === null ? '' : <strong>{g.percent}%</strong>}
              {g.percent === null ? '' : ' · '}
              {g.done} of {g.tiles.length}
            </span>
          </div>
          <ul className="te-tiles">
            {g.tiles.map((t) => (
              <BoardTile
                key={t.id}
                tile={t}
                tabStop={t.id === tabStop}
                latest={t.id === latest}
                pips={trials > 1}
                describedBy={activeTile?.id === t.id ? tipId : undefined}
                onOpen={onOpen}
                onInspect={onInspect}
              />
            ))}
          </ul>
        </div>
      ))}
      {activeTip && activeTile ? (
        <span
          ref={tipRef}
          id={tipId}
          role="tooltip"
          className="tooltip tooltip--top te-board__tip"
          data-open
          style={{ left: activeTip.x, top: activeTip.y }}
        >
          <TileTip tile={activeTile} summary={summaries.get(activeTile.id) ?? ''} pips={trials > 1} />
        </span>
      ) : null}
    </div>
  );
}

/** "01" for TC-01; ids without a number are shown whole. */
function shortId(id: string): string {
  const n = scenarioNumber(id);
  return n === Number.MAX_SAFE_INTEGER ? id : String(n).padStart(2, '0');
}

interface TileProps {
  tile: Tile;
  tabStop: boolean;
  latest: boolean;
  pips: boolean;
  describedBy: string | undefined;
  onOpen: (id: string) => void;
  onInspect: (id: string, btn: HTMLElement) => void;
}

/** Exact element-wise comparison so `[]` and `[null]` (an excluded first trial) are never treated as equal. */
function sameHistory(a: readonly TrialPoints[], b: readonly TrialPoints[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Every snapshot re-creates the tiles; one re-renders only when what it shows changed (2 updates/s × 97 tiles). */
const sameTile = (a: TileProps, b: TileProps) =>
  a.tabStop === b.tabStop && a.latest === b.latest && a.pips === b.pips && a.describedBy === b.describedBy && a.onOpen === b.onOpen && a.onInspect === b.onInspect &&
  a.tile.id === b.tile.id && a.tile.status === b.tile.status && a.tile.points === b.tile.points && a.tile.s === b.tile.s && a.tile.title === b.tile.title &&
  sameHistory(a.tile.history, b.tile.history);

const BoardTile = memo(function BoardTile({ tile, tabStop, latest, pips, describedBy, onOpen, onInspect }: TileProps) {
  const look = STATUS_LOOK[tile.status];
  const finished = isOutcome(tile.status);
  const trials = pips && tile.history.length ? `; trials so far: ${historyText(tile.history)}` : '';
  return (
    <li>
      <button
        type="button"
        data-id={tile.id}
        className={`te-tile is-${tile.status}${look.tone ? ` tone-${look.tone}` : ''}${latest ? ' is-latest' : ''}${pips ? ' te-tile--trials' : ''}`}
        tabIndex={tabStop ? 0 : -1}
        aria-label={`${tile.id}, ${look.label.toLowerCase()}${trials}`}
        aria-describedby={describedBy}
        aria-disabled={finished ? undefined : true}
        onClick={(e) => {
          if (finished) onOpen(tile.id);
          else onInspect(tile.id, e.currentTarget);
        }}
      >
        <span className="te-tile__top">
          <span className="te-tile__num">{shortId(tile.id)}</span>
          <StatusGlyph status={tile.status} />
        </span>
        {pips ? <HistoryPips history={tile.history} /> : null}
      </button>
    </li>
  );
}, sameTile);

function TileTip({ tile, summary, pips }: { tile: Tile; summary: string; pips: boolean }) {
  const look = STATUS_LOOK[tile.status];
  const lead = pips ? `This trial: ${look.label.toLowerCase()}` : look.label;
  const facts = isOutcome(tile.status)
    ? [lead, tile.status === 'excluded' || tile.points === null ? '' : `${tile.points} of 2 points`, tile.s === null ? '' : formatSeconds(tile.s)]
    : [lead];
  return (
    <span className="te-tip">
      <span className="te-tip__title">{tile.title ? `${tile.id} · ${tile.title}` : tile.id}</span>
      <span className="te-tip__facts">{facts.filter(Boolean).join(' · ')}</span>
      {pips && tile.history.length ? <span className="te-tip__facts">Trials so far: {historyText(tile.history)}</span> : null}
      {summary ? <span className="te-tip__summary">{summary.length > 180 ? `${summary.slice(0, 179)}…` : summary}</span> : null}
    </span>
  );
}

/** The board's shape before the first snapshot: the suite's categories and tile counts, shimmering. */
export function BoardSkeleton({ shape }: { shape: readonly number[] }) {
  return (
    <div className="te-board" aria-hidden="true">
      {shape.map((n, i) => (
        <div key={i} className="te-cat">
          <div className="te-cat__head">
            <Skeleton width="1.375rem" height="1.375rem" radius={6} />
            <Skeleton width={i % 3 === 0 ? 120 : i % 3 === 1 ? 96 : 136} height={12} />
            <Skeleton width={52} height={10} className="te-cat__meta" />
          </div>
          <ul className="te-tiles">
            {Array.from({ length: n }, (_, j) => <li key={j}><Skeleton width="2.75rem" height="1.625rem" radius={7} /></li>)}
          </ul>
        </div>
      ))}
    </div>
  );
}
