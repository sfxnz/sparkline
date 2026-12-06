// Storage tab: how much space is left, how hard each disk is working, and how warm the NVMe runs.
import { ChevronRight, CircleSlash, HardDrive, OctagonAlert, TriangleAlert } from 'lucide-react';
import { useCallback, useMemo } from 'react';
import { Link } from 'wouter';
import { paths } from '../../app/routes';
import { TimeSeriesChart, type Threshold } from '../../charts/TimeSeriesChart';
import { EmptyState } from '../../design/components/EmptyState';
import { Panel } from '../../design/components/Panel';
import { Skeleton } from '../../design/components/Skeleton';
import { notReported } from '../../lib/capabilities';
import { formatBytes, formatTemp, percentParts, tempParts } from '../../lib/format';
import { mountKey } from '../../lib/metrics';
import type { DiskInfo, NodeInfo, Sample, SensorInfo } from '../../lib/types';
import { liveStore, useLatest } from '../../store/live';
import { ChartSkeleton, StatSkeleton } from '../placeholders';
import { lastKnown, useNodeFreshness } from '../shared/live';
import { UpdatedAgo } from '../shared/UpdatedAgo';
import { useAlertRules, useDerived, useLastKnown, useNodeInfo, type KeyGetter } from './parts/hooks';
import { LiveStat } from './parts/LiveStat';
import { CollectorErrors } from './parts/Notices';
import { NowLabel } from './parts/NowLabel';
import { bytesRateParts, CAPACITY_LABEL, capacityLevel, capacityPolicy, capacityRules, formatBytesRate, fsFigures, fsUsedPct, iopsParts, type CapacityRule } from './parts/storage';
import './parts/node.css';

const selectStorageError = (s: Sample | null) => s?.errors.storage ?? null;
const selectMounts = (s: Sample | null) => (s ? s.fs.map((f) => `${f.key}\u0000${f.mount}\u0000${f.device}`).join('\u0001') : '');

export default function Storage({ nodeId }: { nodeId: string }) {
  const info = useNodeInfo(nodeId);
  const { hasData, stale, waiting } = useNodeFreshness(nodeId);
  if ((!info || !hasData) && waiting) return <StorageSkeleton />;
  if (!info || !hasData) {
    return (
      <div className="view view--flush nb">
        <CollectorErrors nodeId={nodeId} only={['storage']} detailed />
        <Panel label="Storage">
          <EmptyState icon={HardDrive} title={`No storage readings from ${nodeId} yet`}>
            {stale
              ? `No storage readings were cached before ${nodeId} stopped reporting. They appear as soon as ${nodeId} reconnects.`
              : `Storage readings appear here as soon as the agent on ${nodeId} sends its first sample.`}
          </EmptyState>
        </Panel>
      </div>
    );
  }
  return <StorageView node={nodeId} info={info} />;
}

function StorageView({ node, info }: { node: string; info: NodeInfo }) {
  const collectorError = useLatest(node, selectStorageError);
  const nvme = info.sensors.filter((x) => x.group === 'nvme');
  const diskGap = notReported(info, 'disk');
  return (
    <div className="view view--flush nb">
      <CollectorErrors nodeId={node} only={['storage']} detailed />
      <StorageStats node={node} info={info} failing={Boolean(collectorError)} />
      <CapacityPanel node={node} info={info} />
      {diskGap ? (
        <Panel title="Disks">
          <EmptyState icon={CircleSlash} title={diskGap.label} compact>{diskGap.detail}</EmptyState>
        </Panel>
      ) : info.disks.length ? (
        info.disks.map((d) => <DiskPanel key={d.name} node={node} disk={d} failing={Boolean(collectorError)} />)
      ) : (
        <Panel title="Disks">
          <EmptyState icon={HardDrive} title="No disks reported" compact>
            The agent on {node} did not find any block devices to monitor.
          </EmptyState>
        </Panel>
      )}
      {nvme.length ? <NvmeTemps node={node} sensors={nvme} /> : null}
    </div>
  );
}

// ---------------------------------------------------------------- stat row (every node tab opens with one)

function StorageStats({ node, info, failing }: { node: string; info: NodeInfo; failing: boolean }) {
  const disks = info.disks.map((d) => d.name);
  const sum = (m: string) => (get: KeyGetter) => {
    let total: number | null = null;
    for (const d of disks) {
      const v = get(`disk.${d}.${m}`);
      if (v !== null) total = (total ?? 0) + v;
    }
    return total;
  };
  const busiest = (get: KeyGetter) => {
    let max: number | null = null;
    for (const d of disks) {
      const v = get(`disk.${d}.busy_pct`);
      if (v !== null && (max === null || v > max)) max = v;
    }
    return max;
  };
  const rootPct = (get: KeyGetter) => {
    const used = get('fs.root.used');
    const free = get('fs.root.free');
    return used !== null && free !== null ? fsUsedPct({ used, free }) : null;
  };
  const since = failing && disks[0] ? (lastKnown(liveStore, node, `disk.${disks[0]}.busy_pct`)?.ts ?? null) : null;
  const many = disks.length > 1;
  const diskGap = notReported(info, 'disk');
  return (
    <Panel label="Storage now">
      <NowLabel />
      <div className="nstats">
        <LiveStat nodeId={node} label="Root disk used" format={percentParts} derive={rootPct} unsupported={notReported(info, 'fs.root.used')} footer="Filesystem /" />
        <LiveStat nodeId={node} label="Read" format={bytesRateParts} derive={sum('read_bps')} unsupported={diskGap} stale={failing} updatedAt={since} footer={many ? `All ${disks.length} drives` : disks[0]} />
        <LiveStat nodeId={node} label="Write" format={bytesRateParts} derive={sum('write_bps')} unsupported={diskGap} stale={failing} updatedAt={since} footer={many ? `All ${disks.length} drives` : disks[0]} />
        <LiveStat nodeId={node} label="Busy" format={percentParts} derive={busiest} unsupported={diskGap} stale={failing} updatedAt={since} footer={many ? 'Busiest drive' : 'Time with I/O in flight'} />
      </div>
    </Panel>
  );
}

// ---------------------------------------------------------------- capacity

function CapacityPanel({ node, info }: { node: string; info: NodeInfo }) {
  const mounts = useLatest(node, selectMounts);
  const seededKeys = useDerived(node, () => (mounts ? '' : fsKeysInStore(node).join('|')));
  const { stale } = useNodeFreshness(node);
  const rules = useAlertRules();
  const ruleList = useMemo(() => (Array.isArray(rules) ? rules : []), [rules]);
  const rows: [string, string, string][] = useMemo(
    () =>
      mounts
        ? mounts.split('\u0001').map((r) => r.split('\u0000') as [string, string, string])
        : seededKeys
          ? seededKeys.split('|').map((k): [string, string, string] => [k, mountForKey(info, k), '']).sort((a, b) => a[1].localeCompare(b[1]))
          : [],
    [mounts, seededKeys, info],
  );
  const legendMarks = useMemo(() => {
    const seen = new Map<string, CapacityRule>();
    for (const [key] of rows) {
      for (const r of capacityRules(ruleList, node, key)) {
        const id = `${r.severity}:${r.pct}`;
        if (!seen.has(id)) seen.set(id, r);
      }
    }
    return [...seen.values()].sort((a, b) => a.pct - b.pct);
  }, [rows, ruleList, node]);
  return (
    <Panel
      title="Capacity"
      subtitle={rules === null ? 'Checking the disk-space alert rules…' : rules === 'error' ? 'Alert rules unavailable: bars are not coloured' : capacityPolicy(capacityRules(ruleList, node, 'root'), rows.length > 1 ? '/' : '')}
      actions={
        <>
          {stale ? <UpdatedAgo node={node} label="Last updated" stale /> : null}
          <Link href={paths.alerts} className="ntablink">Alert rules<ChevronRight aria-hidden="true" /></Link>
        </>
      }
    >
      {rows.length ? (
        <>
          <ul className={`nb-fs${stale ? ' is-stale' : ''}`}>
            {rows.map(([key, mount, device]) => <FsRow key={key} node={node} fsKey={key} mount={mount} device={device} rules={capacityRules(ruleList, node, key)} />)}
          </ul>
          {legendMarks.length ? (
            <ul className="nb-fs__legend" aria-label="Capacity threshold legend">
              <li className="nb-fs__legend-label">Threshold marks:</li>
              {legendMarks.map((r) => (
                <li key={`${r.severity}:${r.pct}`} className={`nb-fs__legend-item ${r.severity === 'critical' ? 'tone-crit' : 'tone-warn'}`}>
                  <span className={`nb-fs__legend-tick nb-fs__legend-tick--${r.severity}`} aria-hidden="true" />
                  <span>{r.severity === 'critical' ? 'Critical' : 'Warning'} mark at {+r.pct.toFixed(1)}%</span>
                </li>
              ))}
            </ul>
          ) : null}
        </>
      ) : (
        <EmptyState icon={HardDrive} title="No filesystems reported" compact>
          No mounted filesystems were reported by {node}.
        </EmptyState>
      )}
    </Panel>
  );
}

function fsKeysInStore(node: string): string[] {
  return liveStore.keys(node).flatMap((k) => /^fs\.(.+)\.used$/.exec(k)?.slice(1, 2) ?? []);
}

function mountForKey(info: NodeInfo, key: string): string {
  return info.disks.flatMap((d) => d.mounts).find((m) => mountKey(m) === key) ?? key;
}

function FsRow({ node, fsKey, mount, device, rules }: { node: string; fsKey: string; mount: string; device: string; rules: CapacityRule[] }) {
  const used = useLastKnown(node, `fs.${fsKey}.used`);
  const free = useLastKnown(node, `fs.${fsKey}.free`);
  const total = useLastKnown(node, `fs.${fsKey}.total`);
  const nums = used !== null && free !== null && total !== null ? { used, free, total } : null;
  const fig = nums ? fsFigures(nums) : null;
  const pct = fig?.pct ?? null;
  const level = capacityLevel(pct, rules);
  const Icon = level === 'crit' ? OctagonAlert : TriangleAlert;
  const label = pct === null ? 'Size unknown' : `${pct.toFixed(0)}% used`;
  const reserved = fig && nums && fig.reserved > 0.005 * nums.total ? fig.reserved : null;
  return (
    <li className={`nb-fs__row tone-${level}`}>
      <div className="nb-fs__head">
        <span className="nb-fs__mount">{mount}</span>
        {device ? <span className="nb-meta num">{device}</span> : null}
        {level === 'ok' ? null : (
          <span className="nb-fs__status">
            <Icon aria-hidden="true" />
            <span>{CAPACITY_LABEL[level]}</span>
          </span>
        )}
      </div>
      <div
        className="nb-fs__bar"
        role="meter"
        aria-label={`${mount} used`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct === null ? undefined : Math.round(pct)}
        aria-valuetext={nums && fig ? `${label}: ${formatBytes(nums.used)} of ${formatBytes(fig.usable)} usable, ${formatBytes(nums.free)} free${level === 'ok' ? '' : `. ${CAPACITY_LABEL[level]}`}` : label}
      >
        <span className="nb-fs__fill" style={{ transform: `scaleX(${(pct ?? 0) / 100})` }} />
        {rules.map((r, i) => (
          <span
            key={`${r.severity}-${r.pct}-${i}`}
            className={`nb-fs__tick nb-fs__tick--${r.severity}`}
            style={{ insetInlineStart: `${r.pct}%` }}
            aria-hidden="true"
          />
        ))}
      </div>
      <div className="nb-fs__foot num">
        <span><strong>{label}</strong>{nums && fig ? ` · ${formatBytes(nums.used)} of ${formatBytes(fig.usable)} usable` : null}</span>
        <span>
          {nums ? `${formatBytes(nums.free)} free` : null}
          {reserved !== null ? <span className="nb-meta"> · {formatBytes(reserved)} reserved for root</span> : null}
        </span>
      </div>
    </li>
  );
}

// ---------------------------------------------------------------- disks

function DiskPanel({ node, disk, failing }: { node: string; disk: DiskInfo; failing: boolean }) {
  const rate = useCallback((v: number) => formatBytesRate(v), []);
  const pct = useCallback((v: number) => `${v.toFixed(0)}%`, []);
  const k = (m: string) => `disk.${disk.name}.${m}`;
  const subtitle = [disk.name, disk.size_bytes ? formatBytes(disk.size_bytes) : null, disk.mounts.length ? `mounted at ${disk.mounts.join(', ')}` : null].filter(Boolean).join(' · ');
  const since = failing ? (lastKnown(liveStore, node, k('busy_pct'))?.ts ?? null) : null;
  const ioSeries = useMemo(() => [{ key: `disk.${disk.name}.read_bps`, label: 'Read' }, { key: `disk.${disk.name}.write_bps`, label: 'Write' }], [disk.name]);
  const busySeries = useMemo(() => [{ key: `disk.${disk.name}.busy_pct`, label: 'Busy' }], [disk.name]);
  return (
    <Panel title={disk.model ?? disk.name} subtitle={<span className="num">{subtitle}</span>} actions={failing ? <UpdatedAgo node={node} ts={since} label="Last good reading" stale /> : undefined}>
      <div className="nb-card">
        <div className="nb-stats nb-stats--disk">
          <LiveStat nodeId={node} label="Read" format={bytesRateParts} metric={k('read_bps')} stale={failing} updatedAt={since} />
          <LiveStat nodeId={node} label="Write" format={bytesRateParts} metric={k('write_bps')} stale={failing} updatedAt={since} />
          <LiveStat nodeId={node} label="Read IOPS" format={iopsParts} metric={k('read_iops')} stale={failing} updatedAt={since} />
          <LiveStat nodeId={node} label="Write IOPS" format={iopsParts} metric={k('write_iops')} stale={failing} updatedAt={since} />
          <LiveStat nodeId={node} label="Busy" format={percentParts} metric={k('busy_pct')} stale={failing} updatedAt={since} footer="Time with I/O in flight" />
        </div>
        <div className={`grid nb-grid-disk${failing ? ' is-stale' : ''}`}>
          <TimeSeriesChart node={node} title={`${disk.name} throughput`} series={ioSeries} format={rate} yMin={0} height={200} />
          <TimeSeriesChart node={node} title={`${disk.name} busy`} series={busySeries} format={pct} yMin={0} yMax={100} height={200} />
        </div>
      </div>
    </Panel>
  );
}

// ---------------------------------------------------------------- temperatures

function NvmeTemps({ node, sensors }: { node: string; sensors: SensorInfo[] }) {
  const uniqueCrits = useMemo(() => [...new Set(sensors.map((s) => s.crit_c).filter((c): c is number => c != null))], [sensors]);
  const thresholds = useMemo<Threshold[] | undefined>(
    () => (uniqueCrits.length ? uniqueCrits.map((c) => ({ value: c, label: `Critical ${formatTemp(c)}`, tone: 'crit' as const })) : undefined),
    [uniqueCrits],
  );
  const series = useMemo(
    () => sensors.slice(0, 4).map((s) => ({ key: `temp.${s.id}`, label: s.label.replace(/^NVMe\s+/i, '') })),
    [sensors],
  );
  const fmt = useCallback((v: number) => formatTemp(v), []);
  const subtitle = uniqueCrits.length === 1 && uniqueCrits[0] != null
    ? `Drive reports critical at ${formatTemp(uniqueCrits[0])}`
    : uniqueCrits.length > 1
      ? `Drives report critical at ${uniqueCrits.map((c) => formatTemp(c)).join(' / ')}`
      : 'The drive does not report a critical temperature';
  return (
    <Panel title="NVMe temperature" subtitle={subtitle}>
      <div className="nb-card">
        <div className="nb-stats nb-stats--temps">
          {sensors.map((s) => (
            <LiveStat
              key={s.id}
              nodeId={node}
              label={s.label.replace(/^NVMe\s+/i, '')}
              format={tempParts}
              metric={`temp.${s.id}`}
              footer={s.crit_c != null ? `Critical at ${formatTemp(s.crit_c)}` : undefined}
            />
          ))}
        </div>
        <TimeSeriesChart
          node={node}
          title="NVMe temperature"
          series={series}
          format={fmt}
          height={200}
          thresholds={thresholds}
        />
      </div>
    </Panel>
  );
}

function StorageSkeleton() {
  return (
    <div className="view view--flush nb" aria-busy="true">
      <Panel label="Storage now" busy>
        <div className="nstats"><StatSkeleton /><StatSkeleton /><StatSkeleton /><StatSkeleton /></div>
      </Panel>
      <Panel title="Capacity" busy>
        <div className="nb-fs">
          {[0, 1].map((i) => (
            <div key={i} className="nb-fs__row">
              <Skeleton width={160} height={14} />
              <Skeleton height={8} radius={4} />
              <Skeleton width={240} height={12} />
            </div>
          ))}
        </div>
      </Panel>
      <Panel title={<Skeleton width={220} height={16} />} busy>
        <div className="nb-card">
          <div className="nb-stats nb-stats--disk"><StatSkeleton /><StatSkeleton /><StatSkeleton /><StatSkeleton /><StatSkeleton /></div>
          <div className="grid nb-grid-disk"><ChartSkeleton height={234} /><ChartSkeleton height={234} /></div>
        </div>
      </Panel>
    </div>
  );
}
