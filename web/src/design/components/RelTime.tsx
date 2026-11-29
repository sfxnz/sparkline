import { formatAgo, formatClock } from '../../lib/format';
import { useCluster } from '../../store/cluster';
import { useNow } from '../useNow';

const fullDate = (ts: number) =>
  new Date(ts * 1000).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });

/** "4 min ago" in a <time> carrying the absolute timestamp; ticks on the shared visibility-aware clock. */
export function RelTime({ ts, className, intervalMs = 10_000, prefix }: { ts: number; className?: string; intervalMs?: number; prefix?: string }) {
  const now = useNow(intervalMs);
  const clockOffset = useCluster.getState().clockOffset;
  const ago = formatAgo(ts, now / 1000 + clockOffset);
  return (
    <time dateTime={new Date(ts * 1000).toISOString()} title={fullDate(ts)} className={className}>
      {prefix ? `${prefix}${ago}` : ago}
    </time>
  );
}

/** Absolute wall-clock time ("14:32:05") with the full date as its title. */
export function ClockTime({ ts, className }: { ts: number; className?: string }) {
  return (
    <time dateTime={new Date(ts * 1000).toISOString()} title={fullDate(ts)} className={className}>
      {formatClock(ts)}
    </time>
  );
}
