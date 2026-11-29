// Unified LiveStat for all node tabs: binds one Stat leaf to either a Sample selector, a flattened metric key(s),
// or a derived flattened-key function. Shows skeletons while waiting, keeps last known values dimmed when stale.
import { ChevronRight } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link } from 'wouter';
import { Skeleton } from '../../../design/components/Skeleton';
import { Stat } from '../../../design/components/Stat';
import type { NotReported } from '../../../lib/capabilities';
import type { Formatter } from '../../../lib/format';
import type { Sample } from '../../../lib/types';
import { liveStore, useLatest } from '../../../store/live';
import { lastKnownValue, useNodeFreshness } from '../../shared/live';
import { useDerived, useRerenderOnBufferWrite, type KeyGetter } from './hooks';

const selectNone = () => null;

export interface LiveStatProps {
  nodeId: string;
  label: string;
  format: Formatter;
  /** Stable Sample selector (module scope or memoised) for sample-based readings. */
  select?: (s: Sample | null) => number | null;
  /** Flattened metric key(s) (summed): primary source when `select`/`derive` omitted, or offline fallback for `select`. */
  metric?: string | readonly string[];
  /** Value derived from several flattened keys (last known values). */
  derive?: (get: KeyGetter) => number | null;
  /** Force the dimmed "updated X ago" state (e.g. this collector is failing while the node is fine). */
  stale?: boolean;
  /** When the value went stale, if not at the node's last sample. */
  updatedAt?: number | null;
  unsupported?: NotReported | null;
  /** Makes the whole stat a link to the tab with the detail. */
  href?: string;
  /** Secondary line under the value; accepts a ReactNode or a render function receiving the current value. */
  footer?: ReactNode | ((value: number | null) => ReactNode);
  size?: 'md' | 'lg';
}

export function LiveStat({
  nodeId,
  label,
  select,
  format,
  metric,
  derive,
  stale: forceStale,
  updatedAt,
  unsupported,
  href,
  footer,
  size,
}: LiveStatProps) {
  const { stale: nodeStale, hasData, waiting } = useNodeFreshness(nodeId);
  const live = useLatest(nodeId, select ?? selectNone);
  const useBufferPrimary = !select;
  const derived = useDerived(
    nodeId,
    useBufferPrimary
      ? (derive ?? ((get) => {
          if (!metric) return null;
          if (typeof metric === 'string') return get(metric);
          if (!metric.length) return null;
          let sum = 0;
          for (const k of metric) {
            const v = get(k);
            if (v === null) return null;
            sum += v;
          }
          return sum;
        }))
      : selectNone,
  );

  const fallback = !useBufferPrimary && live === null && nodeStale && metric !== undefined;
  useRerenderOnBufferWrite(nodeId, fallback);
  const value = useBufferPrimary ? derived : (live ?? (fallback ? lastKnownValue(nodeId, metric) : null));

  const isStale = !unsupported && (nodeStale || Boolean(forceStale));

  if (waiting && !unsupported) {
    return (
      <div className={`stat stat--${size ?? 'md'} nstat--loading`}>
        <div className="stat__label">{label}</div>
        <Skeleton width={size === 'lg' ? 112 : 84} height={size === 'lg' ? 30 : 24} radius={8} />
        <Skeleton width={96} height={10} />
      </div>
    );
  }

  const resolvedFooter = typeof footer === 'function' ? footer(value) : footer;
  const lastTs = isStale ? (updatedAt ?? liveStore.lastTs(nodeId)) : null;

  const stat = (
    <Stat
      label={label}
      value={value}
      format={format}
      stale={isStale}
      updatedAt={lastTs}
      unsupported={unsupported}
      reporting={!isStale && (select ? true : hasData)}
      footer={resolvedFooter}
      size={size}
    />
  );

  if (!href || unsupported) return stat;
  return (
    <Link href={href} className="nstat-link">
      {stat}
      <ChevronRight className="nstat-link__chevron" aria-hidden="true" />
    </Link>
  );
}
