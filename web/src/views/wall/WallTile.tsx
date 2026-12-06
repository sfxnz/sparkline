// One node on the wall. The tile shell re-renders only on status changes; every number is its own live leaf
// (useLiveValue) and the glow is written straight to the DOM by useBreath, so a tick costs a few text updates.
import { CircleSlash, Clock } from 'lucide-react';
import { useCallback, useMemo, useRef, useSyncExternalStore } from 'react';
import { AnimatedNumber } from '../../design/components/AnimatedNumber';
import { Skeleton } from '../../design/components/Skeleton';
import { Sparkline } from '../../design/components/Sparkline';
import { StatusPill } from '../../design/components/StatusPill';
import { Unsupported } from '../../design/components/Unsupported';
import { useNow } from '../../design/useNow';
import { interconnectGap, notReported } from '../../lib/capabilities';
import { bytesParts, DASH, formatAgo, formatPercent, tempParts, wattsParts, type Formatter } from '../../lib/format';
import { nodeGpuKey } from '../../lib/gpu';
import { nicHeading, nicModel, noLinkReason } from '../../lib/interconnect';
import type { ReadingTotal } from '../../lib/metrics';
import type { TimeRange } from '../../lib/prefs';
import type { NodeInfo } from '../../lib/types';
import { useNodeDisplayStatus } from '../../store/attention';
import { serverNow, useCluster } from '../../store/cluster';
import { useConnection } from '../../store/connection';
import { liveStore } from '../../store/live';
import { usePrefs } from '../../store/prefs';
import { useNodeGpuGap } from '../node/parts/useGpuGap';
import { useBreath } from '../overview/hooks';
import { shallowEqual, useAcross, useLiveValue, useNodeFreshness, type Freshness } from '../shared/live';
import { useTotalFrom } from '../shared/totalGap';
import { cx7Throughput, gbpsParts, interconnectNames, wallSparkRange } from './model';

/** Single shared window-resize store so N wall tiles share ONE `resize` listener. */
const vhListeners = new Set<() => void>();
let currentVh = typeof window === 'undefined' ? 1080 : window.innerHeight;
function onResize() {
  currentVh = window.innerHeight;
  vhListeners.forEach((fn) => { fn(); });
}
function subscribeVh(cb: () => void): () => void {
  const first = vhListeners.size === 0;
  vhListeners.add(cb);
  if (first && typeof window !== 'undefined') {
    currentVh = window.innerHeight;
    window.addEventListener('resize', onResize);
  }
  return () => {
    vhListeners.delete(cb);
    if (vhListeners.size === 0 && typeof window !== 'undefined') {
      window.removeEventListener('resize', onResize);
    }
  };
}
function useVh(fraction: number, min: number): number {
  const vh = useSyncExternalStore(subscribeVh, () => currentVh, () => 1080);
  return Math.max(min, Math.round(vh * fraction));
}

/** Big number + unit; the unit is fixed while a value animates so the digits never jump between units. */
function BigValue({ value, parts, className }: { value: number | null; parts: Formatter; className?: string }) {
  const unit = value == null ? '' : parts(value).unit;
  const text = useCallback((n: number) => parts(n, unit || undefined).value, [parts, unit]);
  return (
    <span className={`wall-value ${className ?? ''}`}>
      <AnimatedNumber value={value} format={text} scale={unit} className="wall-value__num" />
      {unit && value != null ? <span className="wall-value__unit">{unit}</span> : null}
    </span>
  );
}

const pctParts: Formatter = (n) => ({ value: n.toFixed(0), unit: '%' });
const wParts: Formatter = (n) => wattsParts(n, 'W');

function LiveMetric({ node, metric, parts, quantum, info }: { node: string; metric: string; parts: Formatter; quantum?: number; info: NodeInfo | null }) {
  const value = useLiveValue(node, metric, quantum);
  const gap = notReported(info, metric);
  if (gap) return <Unsupported gap={gap} />;
  return <BigValue value={value} parts={parts} />;
}

function LiveTotal({ node, field, parts, quantum, info }: { node: string; field: ReadingTotal; parts: Formatter; quantum: number; info: NodeInfo | null }) {
  const value = useLiveValue(node, nodeGpuKey(info, field), quantum);
  const gap = useNodeGpuGap(node, field);
  if (gap) return <Unsupported gap={gap} />;
  return <BigValue value={value} parts={parts} />;
}

function TotalFrom({ node, field }: { node: string; field: Exclude<ReadingTotal, 'power_w'> }) {
  const from = useTotalFrom(node, field);
  return from ? <span className="wall-from">{from}</span> : null;
}

function Cx7({ node, info }: { node: string; info: NodeInfo | null }) {
  const names = useMemo(() => interconnectNames(info?.net), [info]);
  const v = useAcross([node], () => {
    const t = cx7Throughput((k) => liveStore.latestValue(node, k), names);
    // 0.8 Mb/s steps (below display precision), but any traffic at all stays above zero.
    return { v: t === null ? null : t > 0 ? Math.max(1, Math.round(t / 1e5) * 1e5) : 0 };
  }, shallowEqual, names.join(','));
  const gap = interconnectGap(info);
  if (gap) return <Unsupported gap={gap} />;
  if (info && !names.length) return <Unsupported gap={{ kind: 'hardware', label: 'No direct link', detail: noLinkReason(nicModel(info.net)) }} />;
  return <BigValue value={v.v} parts={gbpsParts} />;
}

/** "Updated 12 s ago", "Offline · last seen 2 min ago": ticks ONLY while stale or down. */
function Freshness({ id, freshness, fresh }: { id: string; freshness: Freshness; fresh: boolean }) {
  const ticking = freshness === 'stale' || freshness === 'down';
  useNow(1000, ticking);
  const node = useCluster((s) => s.nodes[id]);
  const consoleLive = useConnection((s) => s.status === 'live');
  const last = node?.last_sample_ts ?? liveStore.lastTs(id);
  if (freshness === 'live') return <p className="wall-tile__fresh" aria-hidden="true" />;
  if (freshness === 'waiting') return <p className="wall-tile__fresh">Waiting for the first sample…</p>;
  const ago = last ? formatAgo(last, serverNow()) : null;
  if (freshness === 'down') {
    return (
      <p className="wall-tile__fresh">
        {fresh ? null : <CircleSlash aria-hidden="true" />}
        <span>{ago ? `Last seen ${ago} · ` : ''}{node?.error?.message ?? `${id} is not responding`}</span>
      </p>
    );
  }
  return (
    <p className="wall-tile__fresh">
      <Clock aria-hidden="true" />
      <span>{consoleLive ? 'No new data' : 'Not live'}{ago ? ` · updated ${ago}` : ''}</span>
    </p>
  );
}

export function WallTile({ id, range }: { id: string; range?: TimeRange }) {
  const prefRange = usePrefs((s) => s.timeRange);
  const spark = wallSparkRange(range ?? prefRange);
  const info = useCluster((s) => s.nodes[id]?.info ?? null);
  const { freshness } = useNodeFreshness(id);
  const display = useNodeDisplayStatus(id);
  const ref = useRef<HTMLElement>(null);
  useBreath(ref, id, freshness === 'live');
  const sparkH = useVh(0.075, 48);
  const dim = freshness === 'stale' || freshness === 'down';
  const utilFrom = useTotalFrom(id, 'util');
  const linkLabel = `${nicHeading(nicModel(info?.net))} in + out`;
  // Anchor memory unit to the node's installed memory scale (e.g. TiB on >1 TiB hosts, GiB on 128 GiB hosts)
  // rather than hardcoding GiB.
  const memUnit = info?.mem_total ? bytesParts(info.mem_total).unit : undefined;
  const memParts = useMemo<Formatter>(() => (n, u) => bytesParts(n, u ?? memUnit), [memUnit]);
  const memQuantum = memUnit === 'TiB' ? 0.05 * 1024 ** 4 : 0.1 * 1024 ** 3;

  return (
    <section ref={ref} className={`wall-tile${dim ? ' is-dim' : ''}${freshness === 'down' ? ' is-down' : ''}`} data-breath="0" aria-label={`Node ${id}`} aria-busy={freshness === 'waiting' || undefined}>
      <span className="wall-tile__glow" aria-hidden="true" />
      <header className="wall-tile__head">
        <h2 className="wall-tile__name">{id}</h2>
        <span className="wall-tile__status">
          <StatusPill status={display} />
        </span>
      </header>
      <Freshness id={id} freshness={freshness} fresh={display === 'setup'} />

      {freshness === 'waiting' ? (
        <TileSkeleton sparkH={sparkH} linkLabel={linkLabel} />
      ) : (
        <div className="wall-tile__body">
          <div className="wall-tile__hero">
            <span className="wall-label">GPU utilisation</span>
            <LiveTotal node={id} field="util" parts={pctParts} quantum={1} info={info} />
            <TotalFrom node={id} field="util" />
          </div>
          <div className="wall-tile__spark">
            <Sparkline label={`${id} GPU utilisation${utilFrom ? ` (${utilFrom})` : ''}, ${spark.phrase}`} source={{ node: id, metric: nodeGpuKey(info, 'util'), windowS: spark.windowS }} format={(n) => formatPercent(n)} min={0} max={100} height={sparkH} />
          </div>
          <dl className="wall-tile__stats">
            <div>
              <dt className="wall-label">GPU temperature</dt>
              <dd><LiveTotal node={id} field="temp_c" parts={tempParts} quantum={1} info={info} /><TotalFrom node={id} field="temp_c" /></dd>
            </div>
            <div>
              <dt className="wall-label">GPU power</dt>
              <dd><LiveTotal node={id} field="power_w" parts={wParts} quantum={0.5} info={info} /></dd>
            </div>
            <div>
              <dt className="wall-label">Memory available</dt>
              <dd><LiveMetric node={id} metric="mem.available" parts={memParts} quantum={memQuantum} info={info} /></dd>
            </div>
            <div>
              <dt className="wall-label">{linkLabel}</dt>
              <dd><Cx7 node={id} info={info} /></dd>
            </div>
          </dl>
        </div>
      )}
    </section>
  );
}

function TileSkeleton({ sparkH, linkLabel }: { sparkH: number; linkLabel: string }) {
  return (
    <div className="wall-tile__body" aria-hidden="true">
      <div className="wall-tile__hero">
        <span className="wall-label">GPU utilisation</span>
        <Skeleton width="40%" height="1em" radius="0.75rem" className="wall-skel-hero" />
      </div>
      <Skeleton height={sparkH} radius="0.625rem" />
      <dl className="wall-tile__stats">
        {['GPU temperature', 'GPU power', 'Memory available', linkLabel].map((l) => (
          <div key={l}>
            <dt className="wall-label">{l}</dt>
            <dd><span className="wall-value"><span className="wall-value__num">{DASH}</span></span></dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
