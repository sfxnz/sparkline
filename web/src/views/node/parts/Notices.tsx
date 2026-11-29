import { ChevronRight, Info, OctagonAlert, TriangleAlert, type LucideIcon } from 'lucide-react';
import { useCallback, type ReactNode } from 'react';
import { Link } from 'wouter';
import { paths, type NodeTab } from '../../../app/routes';
import { Panel } from '../../../design/components/Panel';
import { ProblemState } from '../../../design/components/ProblemState';
import { notReported } from '../../../lib/capabilities';
import { andList, formatDuration, sentence } from '../../../lib/format';
import { decodeThrottle, worstSeverity, type ThrottleReason } from '../../../lib/throttle';
import type { NodeInfo, Sample, Severity } from '../../../lib/types';
import { gpuSilentForOf, quietGpusOf } from '../../../store/attention';
import { useCluster } from '../../../store/cluster';
import { liveStore, useLatest } from '../../../store/live';
import { answeredIndexes, gpuAt, gpuCollectorDown, gpuList, silentBackends, stillReport, type SilentBackend } from '../../../lib/gpu';
import { lastKnown } from '../../shared/live';
import { UpdatedAgo } from '../../shared/UpdatedAgo';

// ------------------------------------------------------------------ collector errors

const COLLECTORS: Record<string, { label: string; tab?: NodeTab; metric?: string }> = {
  gpu: { label: 'GPU metrics', tab: 'gpu' },
  memory: { label: 'Memory metrics', tab: 'memory', metric: 'mem' },
  cpu: { label: 'CPU metrics', tab: 'cpu', metric: 'cpu' },
  net: { label: 'Network metrics', tab: 'network', metric: 'net' },
  storage: { label: 'Storage metrics', tab: 'storage', metric: 'disk' },
  thermal: { label: 'Temperature sensors', tab: 'thermals', metric: 'temp' },
  procs: { label: 'Process list', tab: 'processes', metric: 'procs' },
};

export const collectorLabel = (name: string) => COLLECTORS[name]?.label ?? `${name.charAt(0).toUpperCase()}${name.slice(1)} metrics`;

const NO_ERRORS: Record<string, string> = {};
const selectErrors = (s: Sample | null) => s?.errors ?? NO_ERRORS;
const sameErrors = (a: Record<string, string>, b: Record<string, string>) => {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]);
};

export const selectReporting = (s: Sample | null) => (s ? answeredIndexes(s).join(',') : '');

const collectorDown = (info: NodeInfo | null | undefined, name: string) =>
  name === 'gpu' ? gpuCollectorDown(info) : notReported(info, COLLECTORS[name]?.metric ?? name) !== null;

interface GpuSilence {
  index: number;
  quiet: boolean;
  seconds: number;
}
const sameSilence = (a: GpuSilence[], b: GpuSilence[]) =>
  a.length === b.length && a.every((x, i) => b[i]?.index === x.index && b[i].quiet === x.quiet && b[i].seconds === x.seconds);

/** Collector failures from the latest sample, as calm inline notes. `only` limits them to some collectors. A collector
 *  whose metrics the node declares not reported (it could not start) is left out: its panels already say why. A GPU
 *  failure is one note per backend whose GPUs went silent, naming them.
 *  Pass `detailed` on the Storage tab to render its full diagnostic ProblemState panel. */
export function CollectorErrors({ nodeId, only, link, detailed }: { nodeId: string; only?: readonly string[]; link?: boolean; detailed?: boolean }) {
  const info = useCluster((s) => s.nodes[nodeId]?.info);
  const errors = useLatest(nodeId, selectErrors, sameErrors);
  const reportingKey = useLatest(nodeId, selectReporting);
  const silence = useLatest(
    nodeId,
    useCallback(() => {
      const quiet = quietGpusOf(nodeId, info);
      return (info?.gpus ?? []).map((g): GpuSilence => ({ index: g.index, quiet: quiet.includes(g.index), seconds: Math.round(gpuSilentForOf(nodeId, info, g.index) ?? 0) }));
    }, [nodeId, info]),
    sameSilence,
  );
  const shown = (name: string) => (!only || only.includes(name)) && !collectorDown(info, name);
  const reporting = reportingKey ? reportingKey.split(',').map(Number) : [];
  const silent = (shown('gpu') ? silentBackends(info, errors.gpu, reporting) : []).flatMap((b) => {
    const gpus = b.message === null ? b.gpus.filter((g) => silence.some((x) => x.index === g.index && x.quiet)) : b.gpus;
    return gpus.length ? [{ ...b, gpus }] : [];
  });
  const names = Object.keys(errors).filter(shown);
  if (silent.length && !names.includes('gpu')) names.unshift('gpu');
  if (!names.length) return null;
  if (detailed && names.length === 1 && names[0] === 'storage' && errors.storage) {
    const first = info?.disks[0]?.name;
    const since = first ? lastKnown(liveStore, nodeId, `disk.${first}.busy_pct`)?.ts : null;
    return (
      <Panel label="Storage collector status">
        <ProblemState
          compact
          message="Disk activity is not updating"
          cause={`The storage collector on ${nodeId} failed: ${errors.storage}`}
          fix={`The agent retries every sample. If this persists, check \`dmesg\` on ${nodeId} for NVMe or I/O errors. Values below are the last ones read.`}
          footnote={<UpdatedAgo node={nodeId} ts={since} label="Last good reading" stale />}
        />
      </Panel>
    );
  }
  return (
    <ul className="nnotes" aria-label="Metrics unavailable">
      {names.flatMap((name) => {
        const tab = COLLECTORS[name]?.tab;
        const details = link && tab ? (
          <Link href={paths.node(nodeId, tab)} className="nnote__link">
            Details<ChevronRight aria-hidden="true" />
          </Link>
        ) : null;
        if (name === 'gpu' && silent.length) {
          return silent.map((b) => {
            const seconds = Math.min(...b.gpus.map((g) => silence.find((x) => x.index === g.index)?.seconds ?? 0));
            return <SilentNote key={`gpu/${b.backend}`} item={b} seconds={seconds} reporting={reporting} details={details} />;
          });
        }
        return [
          <li key={name} className="nnote tone-warn">
            <TriangleAlert className="nnote__icon" aria-hidden="true" />
            <p className="nnote__text">
              <strong>{collectorLabel(name)} unavailable:</strong> <span className="nnote__msg">{sentence(errors[name] ?? '')}</span>
              <span className="nnote__aside"> Other panels are unaffected.</span>
            </p>
            {details}
          </li>,
        ];
      })}
    </ul>
  );
}

function SilentNote({ item, seconds, reporting, details }: { item: SilentBackend; seconds: number; reporting: readonly number[]; details: ReactNode }) {
  const indexes = item.gpus.map((g) => g.index);
  const names = [...new Set(item.gpus.map((g) => g.name))].join(', ');
  const others = reporting.filter((i) => !indexes.includes(i));
  return (
    <li className="nnote tone-warn">
      <TriangleAlert className="nnote__icon" aria-hidden="true" />
      <p className="nnote__text">
        <strong>{indexes.length === 1 ? 'GPU' : 'GPUs'} {andList(indexes)} ({names}) not responding:</strong>
        {item.message ? <>{' '}<span className="nnote__msg">{sentence(item.message)}</span></> : null}
        <span className="nnote__aside">
          {' '}The <code>{item.backend}</code> backend {seconds > 0 ? `has sent no reading for ${formatDuration(seconds)}` : 'sent no reading this tick'}.
          {others.length ? ` ${stillReport(others)}` : null}
        </span>
      </p>
      {details}
    </li>
  );
}

// ------------------------------------------------------------------ throttle reasons

export const SEVERITY_META: Record<Severity, { label: string; icon: LucideIcon; tone: string }> = {
  info: { label: 'Info', icon: Info, tone: 'tone-info' },
  warning: { label: 'Warning', icon: TriangleAlert, tone: 'tone-warn' },
  critical: { label: 'Critical', icon: OctagonAlert, tone: 'tone-crit' },
};

/** Reasons that actually limit clocks ("Idle" only means there is no work). */
export const limiting = (reasons: readonly ThrottleReason[]) => reasons.filter((r) => r.code !== 'gpu_idle');

/** Where the SM clock sits against its maximum: near it ('full'), well below it with no work ('idle') or with work
 *  ('low'), or unknown (null). An idle GB10 reports mask 0x0 at about 7% of its maximum clock. */
export type ClockLevel = 'full' | 'idle' | 'low' | null;
export function clockLevel(s: Sample | null, maxMhz: number | null, index: number): ClockLevel {
  const g = gpuAt(s?.gpu, index);
  if (g?.sm_mhz == null || !maxMhz) return null;
  if (g.sm_mhz >= 0.8 * maxMhz) return 'full';
  return g.util == null || g.util < 10 ? 'idle' : 'low';
}

const NO_LIMIT_TEXT: Record<Exclude<ClockLevel, null> | 'unknown', string> = {
  full: 'Running at full speed — no clock limits active',
  idle: 'No clock limits active — clocks are low because the GPU is idle',
  low: 'No clock limits active — the driver is running the clocks below maximum',
  unknown: 'No clock limits active',
};

export function throttleHeadline(reasons: readonly ThrottleReason[], clocks: ClockLevel = null): { text: string; severity: Severity | 'ok' } {
  const active = limiting(reasons);
  if (!active.length) {
    return reasons.length
      ? { text: 'Idle — clocks are lowered because there is no work', severity: 'ok' }
      : { text: NO_LIMIT_TEXT[clocks ?? 'unknown'], severity: 'ok' };
  }
  const sev = worstSeverity(active) ?? 'info';
  const names = active.map((r) => r.title.toLowerCase()).join(', ');
  return { text: `Clocks limited by ${names}`, severity: sev };
}

/** The headline as a header badge: the worst limiting reason ("Thermal limit +1"), else "Idle" or "Not limited". */
export function throttleBadge(reasons: readonly ThrottleReason[]): { label: string; severity: Severity | 'ok' } {
  const active = worstFirst(limiting(reasons));
  const worst = active[0];
  if (!worst) return { label: reasons.length ? 'Idle' : 'Not limited', severity: 'ok' };
  return { label: active.length > 1 ? `${worst.title} +${active.length - 1}` : worst.title, severity: worst.severity };
}

const RANK: Record<Severity, number> = { critical: 0, warning: 1, info: 2 };
const worstFirst = (reasons: readonly ThrottleReason[]) => [...reasons].sort((a, b) => RANK[a.severity] - RANK[b.severity] || a.bit - b.bit);

/** Active reasons, most severe first. */
export function ThrottleRows({ reasons }: { reasons: readonly ThrottleReason[] }) {
  const sorted = worstFirst(reasons);
  return (
    <ul className="throttle">
      {sorted.map((r) => {
        const m = SEVERITY_META[r.severity];
        const Icon = m.icon;
        return (
          <li key={r.bit} className={`throttle__row ${m.tone}`}>
            <span className="throttle__sev">
              <Icon aria-hidden="true" />
              <span>{m.label}</span>
            </span>
            <span className="throttle__body">
              <span className="throttle__title">{r.title}</span>
              <span className="throttle__why">{r.explanation}</span>
            </span>
          </li>
        );
      })}
    </ul>
  );
}

interface GpuMask { index: number; mask: number | null }
const selectMasks = (s: Sample | null): GpuMask[] => (s?.gpu ?? []).toSorted((a, b) => a.index - b.index).map((g) => ({ index: g.index, mask: g.throttle_mask }));
const sameMasks = (a: GpuMask[], b: GpuMask[]) => a.length === b.length && a.every((x, i) => b[i]?.index === x.index && b[i].mask === x.mask);

/** Summary-tab note: shown only while something limits the clocks of any GPU. On a node with several GPUs, it names
 *  the GPUs at the worst severity. */
export function ThrottleNotice({ nodeId }: { nodeId: string }) {
  const info = useCluster((s) => s.nodes[nodeId]?.info);
  const masks = useLatest(nodeId, selectMasks, sameMasks);
  const limited = masks.flatMap(({ index, mask }) => {
    const reasons = decodeThrottle(mask);
    return limiting(reasons).length ? [{ index, reasons }] : [];
  });
  const all = limited.flatMap((g) => limiting(g.reasons));
  const worst = worstSeverity(all);
  if (!worst) return null;
  const m = SEVERITY_META[worst];
  const Icon = m.icon;
  const named = (info?.gpus.length ?? 0) > 1 || masks.length > 1;
  const heads = limited.map((g) => ({ index: g.index, head: throttleHeadline(g.reasons) })).filter((g) => g.head.severity === worst);
  const said = [...new Set(heads.map((g) => g.head.text))]
    .map((text) => (named ? `${gpuList(heads.filter((g) => g.head.text === text).map((g) => g.index))}: ${text}` : text))
    .join('; ');
  const reasonCount = new Set(all.map((r) => r.bit)).size;
  return (
    <div className={`nnote ${m.tone}`}>
      <Icon className="nnote__icon" aria-hidden="true" />
      <p className="nnote__text">
        {/* Only the worst reason's explanation: three explanations under one heading read as a wall of text,
            and the GPU tab lists every reason with its own. */}
        <strong>{m.label}: {said}.</strong> <span className="nnote__msg">{worstFirst(all)[0]?.explanation}{reasonCount > 1 || heads.length < limited.length ? ' The GPU tab explains the others.' : ''}</span>
      </p>
      <Link href={paths.node(nodeId, 'gpu')} className="nnote__link">
        GPU<ChevronRight aria-hidden="true" />
      </Link>
    </div>
  );
}
