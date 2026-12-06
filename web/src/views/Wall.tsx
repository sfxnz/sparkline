import { ChevronLeft, ChevronRight, CircleCheck, Clock, Maximize, Minimize, Pause, Play, X } from 'lucide-react';
import { AnimatePresence, m } from 'motion/react';
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Link, useLocation, useSearch } from 'wouter';
import { paths } from '../app/routes';
import { AnimatedNumber } from '../design/components/AnimatedNumber';
import { Button, IconButton } from '../design/components/Button';
import { Select } from '../design/components/Select';
import { StatusPill, nodeDisplayStatus } from '../design/components/StatusPill';
import { prefersReducedMotion, springs } from '../design/motion';
import { useNow } from '../design/useNow';
import { worstCondition } from '../lib/condition';
import { DASH, formatDuration, wattsParts } from '../lib/format';
import { nodeGpuKey } from '../lib/gpu';
import { isNewNode } from '../lib/onboarding';
import { parseTimeRange, TIME_RANGES, updateSearchParams, type TimeRange } from '../lib/prefs';
import { useLiveConditions, worstLevel } from '../store/attention';
import { serverNow, useCluster } from '../store/cluster';
import { useConnection } from '../store/connection';
import { openAlertLevel, useEvents } from '../store/events';
import { liveStore } from '../store/live';
import { usePrefs } from '../store/prefs';
import { clusterGpuNow, useClusterHealth, useOnlineIds } from './overview/hooks';
import { shallowEqual, useAcross } from './shared/live';
import { excl } from './shared/totalGap';
import { isWallFilterPreset, parseWallFilter, parseWallSort, selectWallNodes, tickerAlerts, wallColumns, type WallSort } from './wall/model';
import { useFullscreen, useIdle, useWakeLock } from './wall/useWallChrome';
import { WallTile } from './wall/WallTile';
import './wall/wall.css';

const RANGE_LABELS: Record<TimeRange, string> = {
  live: 'Live',
  '5m': '5m',
  '1h': '1h',
  '24h': '24h',
  '7d': '7d',
};

/** Full-screen ambient display for a wall-mounted screen: no chrome, type that scales with the viewport. */
export default function Wall() {
  const search = useSearch();
  const [pathname, navigate] = useLocation();
  const timeRange = usePrefs((s) => s.timeRange);
  const setPrefs = usePrefs((s) => s.set);

  const params = useMemo(() => new URLSearchParams(search), [search]);
  const urlRange = useMemo(() => parseTimeRange(params.get('range')), [params]);
  const sort = useMemo(() => parseWallSort(params.get('sort')), [params]);
  const filter = useMemo(() => parseWallFilter(params.get('filter')), [params]);

  const prevUrlRange = useRef(urlRange);
  const prevTimeRange = useRef(timeRange);
  useEffect(() => {
    const urlChanged = prevUrlRange.current !== urlRange;
    const prefChanged = prevTimeRange.current !== timeRange;
    prevUrlRange.current = urlRange;
    prevTimeRange.current = timeRange;

    if (urlRange && urlRange !== timeRange && (urlChanged || !prefChanged)) {
      setPrefs({ timeRange: urlRange });
      return;
    }
    if (prefChanged && urlRange !== timeRange) {
      const nextSearch = updateSearchParams({ range: timeRange }, search);
      navigate(`${pathname}${nextSearch}`, { replace: true });
    }
  }, [urlRange, timeRange, setPrefs, search, pathname, navigate]);

  const onRangeChange = useCallback(
    (next: TimeRange) => {
      setPrefs({ timeRange: next });
      const nextSearch = updateSearchParams({ range: next }, search);
      navigate(`${pathname}${nextSearch}`, { replace: true });
    },
    [setPrefs, search, pathname, navigate],
  );
  const onSortChange = useCallback(
    (next: WallSort) => {
      const nextSearch = updateSearchParams({ sort: next === 'default' ? null : next }, search);
      navigate(`${pathname}${nextSearch}`, { replace: true });
    },
    [search, pathname, navigate],
  );
  const onFilterChange = useCallback(
    (next: string) => {
      const nextSearch = updateSearchParams({ filter: next === 'all' ? null : next }, search);
      navigate(`${pathname}${nextSearch}`, { replace: true });
    },
    [search, pathname, navigate],
  );

  const order = useCluster((s) => s.order);
  const statusKey = useCluster((s) =>
    s.order.map((id) => `${id}:${s.nodes[id]?.status ?? ''}:${isNewNode(s.nodes[id]) ? '1' : '0'}`).join('|'),
  );
  const consoleLive = useConnection((s) => s.status === 'live');
  const events = useEvents((s) => s.events);
  const needLive = sort === 'util' || sort === 'temp';
  const needConditions = sort === 'status' || filter === 'issues';
  const conditions = useLiveConditions(needConditions ? order : []);
  const liveKey = useAcross(
    needLive ? order : [],
    () => {
      const nodes = useCluster.getState().nodes;
      return order
        .map((id) => {
          const info = nodes[id]?.info;
          return `${String(liveStore.latestValue(id, nodeGpuKey(info, 'util')) ?? '')}:${String(liveStore.latestValue(id, nodeGpuKey(info, 'temp_c')) ?? '')}`;
        })
        .join('|');
    },
    Object.is,
    statusKey,
  );

  const visibleOrder = useMemo(() => {
    if (sort === 'default' && filter === 'all') return order;
    const nodes = useCluster.getState().nodes;
    return selectWallNodes(order, sort, filter, (id) => {
      const n = nodes[id];
      const info = n?.info;
      const alert = openAlertLevel(events, id);
      const nodeCond = conditions[id];
      const condLevel = nodeCond ? (worstCondition(nodeCond)?.level ?? null) : null;
      const display = nodeDisplayStatus(n?.status, worstLevel(alert, condLevel), consoleLive, isNewNode(n));
      return {
        id,
        hostname: info?.hostname,
        status: n?.status,
        display,
        util: needLive ? liveStore.latestValue(id, nodeGpuKey(info, 'util')) : null,
        temp: needLive ? liveStore.latestValue(id, nodeGpuKey(info, 'temp_c')) : null,
      };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order, sort, filter, statusKey, consoleLive, events, conditions, needLive, liveKey]);

  const idle = useIdle(3000);
  const fs = useFullscreen();
  useWakeLock();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('dialog[open]')) navigate(paths.overview);
    };
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('keydown', onKey); };
  }, [navigate]);

  const colCount = order.length && visibleOrder.length ? wallColumns(visibleOrder.length) : 1;
  return (
    <main className="wall" id="main" data-idle={idle || undefined}>
      <div className="wall-controls">
        <Select size="sm" aria-label="Time range" value={timeRange} onChange={(e) => { onRangeChange(e.target.value as TimeRange); }}>
          {TIME_RANGES.map((r) => (
            <option key={r} value={r}>{RANGE_LABELS[r]}</option>
          ))}
        </Select>
        <Select size="sm" aria-label="Sort nodes" value={sort} onChange={(e) => { onSortChange(e.target.value as WallSort); }}>
          <option value="default">Cluster order</option>
          <option value="status">Status (alerts first)</option>
          <option value="util">GPU utilisation</option>
          <option value="temp">GPU temperature</option>
          <option value="name">Name</option>
        </Select>
        <Select size="sm" aria-label="Filter nodes" value={filter} onChange={(e) => { onFilterChange(e.target.value); }}>
          <option value="all">All nodes</option>
          <option value="issues">Needs attention</option>
          <option value="online">Online</option>
          <option value="offline">Offline / stale</option>
          {!isWallFilterPreset(filter) ? <option value={filter}>Match: {filter}</option> : null}
        </Select>
        {fs.supported ? (
          <Button variant="secondary" size="sm" icon={fs.on ? <Minimize /> : <Maximize />} onClick={fs.toggle}>
            {fs.on ? 'Exit full screen' : 'Enter full screen'}
          </Button>
        ) : null}
        <Link href={paths.overview} className="btn btn--secondary btn--sm" aria-keyshortcuts="Escape">
          <span className="btn__icon" aria-hidden="true">
            <X />
          </span>
          <span>Exit wall mode</span>
        </Link>
      </div>

      <header className="wall-top">
        <Hero />
        <WallClock />
      </header>

      <div className="wall-grid" style={{ '--wall-cols': colCount } as CSSProperties}>
        {!order.length ? (
          <WaitingTile />
        ) : visibleOrder.length ? (
          visibleOrder.map((id) => <WallTile key={id} id={id} range={timeRange} />)
        ) : (
          <FilteredEmptyTile filter={filter} onClear={() => { onFilterChange('all'); }} />
        )}
      </div>

      <AlertTicker />
    </main>
  );
}

function Hero() {
  const health = useClusterHealth();
  return (
    <div className="wall-hero">
      <span className="wall-hero__pill">
        <StatusPill status={health.status} label={health.label} />
      </span>
      <h1 className="wall-hero__sentence">{health.sentence}</h1>
      <ClusterLine />
    </div>
  );
}

const pct = (n: number) => n.toFixed(0);
const watts = (n: number) => wattsParts(n, 'W').value;
const liveNodes = (n: number) => (n === 1 ? '1 live node' : `${String(n)} live nodes`);

/** Cluster-wide GPU load and GPU-rail power, from the nodes that are live right now. */
function ClusterLine() {
  const ids = useOnlineIds();
  const nodesKey = useCluster((s) =>
    ids.map((id) => `${id}:${s.nodes[id]?.info?.gpus.length ?? -1}:${s.nodes[id]?.info?.unsupported.length ?? 0}`).join('|'),
  );
  const v = useAcross(
    ids,
    () => {
      const now = clusterGpuNow(ids, useCluster.getState().nodes);
      return {
        util: now.util === null ? null : Math.round(now.util),
        power: now.power === null ? null : Math.round(now.power * 2) / 2,
        dropped: now.dropped,
        utilFrom: now.utilFrom,
        utilNodes: now.utilNodes,
        utilGap: now.utilGap?.label ?? DASH,
        powerGap: now.powerGap?.label ?? DASH,
      };
    },
    shallowEqual,
    nodesKey,
  );
  if (!ids.length) return <p className="wall-hero__line">No live data</p>;
  const across = v.utilNodes === ids.length ? liveNodes(ids.length) : `${String(v.utilNodes)} of ${liveNodes(ids.length)}`;
  return (
    <p className="wall-hero__line">
      {v.util === null ? (
        <span>GPU utilisation: {v.utilGap}</span>
      ) : (
        <>
          <span>GPU </span>
          <AnimatedNumber value={v.util} format={pct} />
          <span>% across {across}{v.utilFrom ? ` (${v.utilFrom})` : ''}</span>
        </>
      )}
      <span className="wall-hero__sep" aria-hidden="true">·</span>
      {v.power === null ? (
        <span>GPU power: {v.powerGap}</span>
      ) : (
        <>
          <AnimatedNumber value={v.power} format={watts} />
          <span> W GPU power{v.dropped ? ` · ${excl(v.dropped.split('\n'))}` : ''}</span>
        </>
      )}
    </p>
  );
}

/** Shows hours & minutes only: ticks every 15 s on the shared visibility-aware clock instead of 1 Hz. */
function WallClock() {
  const now = useNow(15_000);
  const d = new Date(now);
  const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const date = d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
  return (
    <div className="wall-clock">
      <time className="wall-clock__time" dateTime={d.toISOString()}>{time}</time>
      <span className="wall-clock__date">{date}</span>
    </div>
  );
}

function WaitingTile() {
  const everLive = useConnection((s) => s.everLive);
  return (
    <section className="wall-tile wall-tile--empty" aria-label="No nodes">
      <p className="wall-hero__sentence">{everLive ? 'No nodes configured' : 'Connecting to Sparkline…'}</p>
    </section>
  );
}

function FilteredEmptyTile({ filter, onClear }: { filter: string; onClear: () => void }) {
  return (
    <section className="wall-tile wall-tile--empty" aria-label="Filtered nodes">
      <p className="wall-hero__sentence">No nodes match “{filter}”</p>
      <Button variant="secondary" size="sm" onClick={onClear}>
        Show all nodes
      </Button>
    </section>
  );
}

const CYCLE_MS = 8000;

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(prefersReducedMotion);
  useEffect(() => {
    if (typeof matchMedia !== 'function') return;
    const mq = matchMedia('(prefers-reduced-motion: reduce)');
    const sync = () => { setReduced(mq.matches); };
    sync();
    mq.addEventListener('change', sync);
    return () => { mq.removeEventListener('change', sync); };
  }, []);
  return reduced;
}

/** Quiet footer only calls `useClusterHealth()` when there are no open alerts to display. */
function QuietTicker() {
  const health = useClusterHealth();
  const clear = health.status === 'healthy';
  return (
    <footer className={`wall-ticker wall-ticker--quiet${clear ? '' : ' wall-ticker--pending'}`}>
      {clear ? <CircleCheck className="wall-ticker__ok" aria-hidden="true" /> : <Clock className="wall-ticker__wait" aria-hidden="true" />}
      <span>{clear ? 'No open alerts' : 'No open alerts yet'}</span>
      <Link href={paths.alerts} className="wall-ticker__link wall-ticker__link--quiet">
        View alerts
      </Link>
    </footer>
  );
}

/** Open alerts, one at a time, changing calmly every 8 s (auto-paused under reduced motion), with manual navigation and deep link to Alerts. */
function AlertTicker() {
  const events = useEvents((s) => s.events);
  const alerts = useMemo(() => tickerAlerts(events), [events]);
  const [index, setIndex] = useState(0);
  const reducedMotion = usePrefersReducedMotion();
  const [prevReduced, setPrevReduced] = useState(reducedMotion);
  const [userPaused, setUserPaused] = useState<boolean | null>(null);
  if (reducedMotion !== prevReduced) {
    setPrevReduced(reducedMotion);
    setUserPaused(null);
  }
  const paused = userPaused ?? reducedMotion;

  const prev = useCallback(() => { setIndex((i) => i - 1); }, []);
  const next = useCallback(() => { setIndex((i) => i + 1); }, []);
  const togglePause = useCallback(() => {
    setUserPaused((p) => !(p ?? reducedMotion));
  }, [reducedMotion]);

  useEffect(() => {
    if (alerts.length < 2 || paused) return;
    const t = setInterval(next, CYCLE_MS);
    return () => { clearInterval(t); };
  }, [alerts.length, paused, next]);
  useNow(10_000, alerts.length > 0);

  if (!alerts.length) return <QuietTicker />;

  const len = alerts.length;
  const i = ((index % len) + len) % len;
  const a = alerts[i];
  if (!a) return null;
  const pillStatus = a.severity === 'critical' ? 'critical' : a.severity === 'warning' ? 'warning' : 'unknown';
  return (
    <footer className="wall-ticker" aria-label="Open alerts ticker">
      <span className="wall-ticker__count num">
        {alerts.length} open {alerts.length === 1 ? 'alert' : 'alerts'}
        {alerts.length > 1 ? <span className="wall-ticker__pos"> · {i + 1} of {alerts.length}</span> : null}
      </span>
      <AnimatePresence mode="wait" initial={false}>
        <m.div key={a.id} className="wall-ticker__item" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={springs.gentle}>
          <Link href={`${paths.alerts}?event=${a.id}`} className="wall-ticker__link">
            <span className="wall-ticker__sev">
              <StatusPill status={pillStatus} label={a.severity === 'info' ? 'Info' : undefined} size="md" />
            </span>
            <span className="wall-ticker__title">{a.title}</span>
            <span className="wall-ticker__detail">{a.detail}</span>
            <span className="wall-ticker__since num">{serverNow() - a.ts < 5 ? 'just now' : `for ${formatDuration(serverNow() - a.ts)}`}</span>
          </Link>
        </m.div>
      </AnimatePresence>
      {alerts.length > 1 ? (
        <div className="wall-ticker__controls" role="group" aria-label="Alert ticker controls">
          <IconButton size="sm" variant="ghost" className="wall-ticker__btn" icon={<ChevronLeft />} aria-label="Previous alert" onClick={prev} />
          <IconButton
            size="sm"
            variant="ghost"
            className="wall-ticker__btn"
            icon={paused ? <Play /> : <Pause />}
            aria-label={paused ? 'Resume alert rotation' : 'Pause alert rotation'}
            aria-pressed={paused}
            onClick={togglePause}
          />
          <IconButton size="sm" variant="ghost" className="wall-ticker__btn" icon={<ChevronRight />} aria-label="Next alert" onClick={next} />
        </div>
      ) : null}
    </footer>
  );
}
