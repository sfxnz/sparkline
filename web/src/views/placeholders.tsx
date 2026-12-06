// Layout-matching loading placeholders shared by the screens until their live content lands.
import { Panel } from '../design/components/Panel';
import { Skeleton } from '../design/components/Skeleton';

const toRem = (v: number | string) => (typeof v === 'number' ? `${v / 16}rem` : v);

export function StatSkeleton({ wide }: { wide?: boolean }) {
  return (
    <div className="ph-stat">
      <Skeleton width="4.5rem" height="0.75rem" />
      <Skeleton width={wide ? '7.5rem' : '5.5rem'} height="1.625rem" radius="0.5rem" />
    </div>
  );
}

export function ChartSkeleton({ height = '12.5rem' }: { height?: number | string }) {
  const total = toRem(height);
  return (
    <div className="ph-chart" style={{ height: total }}>
      <Skeleton width="10rem" height="0.75rem" />
      <Skeleton height={`calc(${total} - 1.75rem)`} radius="0.625rem" />
    </div>
  );
}

export function RowsSkeleton({ rows = 5 }: { rows?: number }) {
  return (
    <div className="ph-rows">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="ph-row">
          <Skeleton width="1rem" height="1rem" radius="0.5rem" />
          <Skeleton width={`${30 + ((i * 17) % 35)}%`} height="0.8125rem" />
          <Skeleton width="3.5rem" height="0.75rem" style={{ marginInlineStart: 'auto' }} />
        </div>
      ))}
    </div>
  );
}

export function ChartPanelSkeleton({ title, height }: { title: string; height?: number | string }) {
  return (
    <Panel title={title} busy>
      <ChartSkeleton height={height} />
    </Panel>
  );
}

export function PageSkeleton({ rows = 5 }: { rows?: number }) {
  return (
    <div className="view" aria-busy="true">
      <Panel title="Loading…" busy>
        <RowsSkeleton rows={rows} />
      </Panel>
    </div>
  );
}
