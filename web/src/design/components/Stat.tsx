import { ArrowDownRight, ArrowUpRight, Minus } from 'lucide-react';
import { useCallback, type ReactNode } from 'react';
import type { NotReported } from '../../lib/capabilities';
import { DASH, formatAgo, type Formatter } from '../../lib/format';
import { useCluster } from '../../store/cluster';
import { useNow } from '../useNow';
import { AnimatedNumber } from './AnimatedNumber';
import { NoData, Unsupported } from './Unsupported';
import './Stat.css';

interface Props {
  label: string;
  value: number | null | undefined;
  format: Formatter;
  /** Optional change vs a reference, already formatted, with its direction (for icon + accessible text). */
  delta?: { text: string; direction: 'up' | 'down' | 'flat'; label?: string };
  /** Dim the value; without a footer, also show "updated 12 s ago" (epoch seconds of the last real update). */
  stale?: boolean;
  updatedAt?: number | null;
  unsupported?: NotReported | null;
  reporting?: boolean;
  size?: 'md' | 'lg';
  /** Use the measured value immediately when the count must agree with other parts of a snapshot. */
  instant?: boolean;
  footer?: ReactNode;
  /** Shown in place of the footer under a gap: context that stays true when the value is missing. */
  gapFooter?: ReactNode;
}

export function Stat({ label, value, format, delta, stale, updatedAt, unsupported, reporting, size = 'md', instant, footer, gapFooter }: Props) {
  const target = value == null || !Number.isFinite(value) ? null : format(value);
  const unit = target?.unit ?? '';
  const textFor = useCallback((n: number) => format(n, unit || undefined).value, [format, unit]);
  const DeltaIcon = delta?.direction === 'up' ? ArrowUpRight : delta?.direction === 'down' ? ArrowDownRight : Minus;
  const gap = !!unsupported || (!!reporting && target === null);

  return (
    <div className={`stat stat--${size}${stale ? ' stat--stale' : ''}`}>
      <div className="stat__label">{label}</div>
      {gap ? (
        <div className="stat__unsupported">
          {unsupported ? <Unsupported gap={unsupported} /> : <NoData />}
        </div>
      ) : (
        <div className="stat__value">
          {instant
            ? <span className="num stat__number">{target?.value ?? DASH}</span>
            : <AnimatedNumber value={value} format={textFor} scale={unit} className="stat__number" />}
          {unit && target?.value !== DASH ? <span className="stat__unit">{unit}</span> : null}
          {delta ? (
            <span className={`stat__delta stat__delta--${delta.direction}`}>
              <DeltaIcon aria-hidden="true" />
              <span>{delta.text}</span>
              {delta.label ? <span className="stat__delta-label">{delta.label}</span> : null}
            </span>
          ) : null}
        </div>
      )}
      {/* Stale: the value dims. A stat keeps its own caption (its context still matters, and the screen labels the
          group "last known values" once); only a stat with no caption says its age itself. */}
      {gap ? (gapFooter ? <div className="stat__footer">{gapFooter}</div> : null) : footer ? <div className="stat__footer">{footer}</div> : stale ? <StaleNote updatedAt={updatedAt ?? null} /> : null}
    </div>
  );
}

function StaleNote({ updatedAt }: { updatedAt: number | null }) {
  const now = useNow(1000, updatedAt != null);
  const clockOffset = useCluster((s) => s.clockOffset);
  return (
    <div className="stat__footer stat__footer--stale">
      {updatedAt ? `Updated ${formatAgo(updatedAt, now / 1000 + clockOffset)}` : 'No recent data'}
    </div>
  );
}
