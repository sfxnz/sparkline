// Single unified "Updated X ago" indicator driven by the shared visibility-aware clock.
// Replaces the 4 duplicate StaleAge / StaleSince / UpdatedAgo components across Node tabs.
import { Clock } from 'lucide-react';
import { useCallback, useSyncExternalStore } from 'react';
import { useNow } from '../../design/useNow';
import '../../design/components/StatusPill.css';
import { formatAgo } from '../../lib/format';
import { useCluster } from '../../store/cluster';
import { liveStore } from '../../store/live';

export interface UpdatedAgoProps {
  /** Node ID (used to look up `liveStore.lastTs(node)` when `ts` is omitted). */
  node?: string;
  /** Explicit epoch-seconds timestamp (overrides `liveStore.lastTs(node)`). */
  ts?: number | null;
  /** Prefix before the relative age (e.g. "Updated", "Last updated", "Last good reading"). */
  label?: string;
  /** Copy when no timestamp is known. */
  empty?: string;
  /** Dim/stale styling with clock icon and optional "· not live" suffix. */
  stale?: boolean;
  /** Trailing note when live (e.g. "refreshes every 5 s"). */
  suffix?: string;
  /** Show " · not live" when `stale` is true (used by the Processes panel). */
  notLiveSuffix?: boolean;
  /** Visual style: 'inline' (icon + text), 'pill' (StatusPill capsule), or 'plain' (text only). */
  variant?: 'inline' | 'pill' | 'plain';
  className?: string;
}

const noopSubscribe = () => () => undefined;

export function UpdatedAgo({
  node,
  ts,
  label = 'Updated',
  empty = 'No recent data',
  stale = false,
  suffix,
  notLiveSuffix = false,
  variant = 'inline',
  className,
}: UpdatedAgoProps) {
  const subscribeLast = useCallback(
    (cb: () => void) => (ts === undefined && node ? liveStore.subscribeSample(node, cb) : () => undefined),
    [ts, node],
  );
  const liveLast = useSyncExternalStore(
    ts === undefined && node ? subscribeLast : noopSubscribe,
    () => (node ? liveStore.lastTs(node) : null),
    () => (node ? liveStore.lastTs(node) : null),
  );
  const last = ts !== undefined ? ts : liveLast;
  const nowMs = useNow(1000, last != null);
  const clockOffset = useCluster((s) => s.clockOffset);
  const now = nowMs / 1000 + clockOffset;
  const text = last ? `${label} ${formatAgo(last, now)}` : empty;

  if (variant === 'pill') {
    return (
      <span className={`status status--pill status--sm tone-stale${className ? ` ${className}` : ''}`}>
        <Clock className="status__icon" aria-hidden="true" strokeWidth={2.25} />
        <span className="status__label">{text}</span>
      </span>
    );
  }

  if (variant === 'plain') {
    return <span className={`updated-ago updated-ago--plain num${className ? ` ${className}` : ''}`}>{text}</span>;
  }

  return (
    <span className={`updated-ago num${stale ? ' updated-ago--stale' : ''}${className ? ` ${className}` : ''}`}>
      {stale ? <Clock aria-hidden="true" /> : null}
      <span>
        {text}
        {suffix && !stale ? <span className="updated-ago__suffix"> · {suffix}</span> : null}
        {stale && notLiveSuffix ? <span className="updated-ago__suffix"> · not live</span> : null}
      </span>
    </span>
  );
}
