// "What will this benchmark compete with?" sentences and run/cancel phrasing.
import { formatBytes } from '../../../lib/format';
import { gpuAt } from '../../../lib/gpu';
import { nicModel, nicNoun } from '../../../lib/interconnect';
import type { BenchSpec, NetIfInfo, NodeStatus, ProcSample, Sample } from '../../../lib/types';
import { gpuProcesses, isServing, topGpuProcess, workloadName } from '../../shared/workloads';
import { listNodes } from './format';
import type { GpuIndex } from './params';

export interface Competition {
  node: string;
  /** "spark1 is currently serving DeepSeek-V4.1-Flash-EXL3 at 96% GPU; results will be lower and the workload will slow down." */
  text: string;
  /** Something is running that the benchmark will compete with. */
  busy: boolean;
  stale?: boolean;
}

const consequence = 'results will be lower and the workload will slow down';
const GPU_BUSY_PCT = 10;
const CPU_BUSY_PCT = 25;
const DISK_BUSY_PCT = 20;
const LINK_BUSY_BPS = 100e6; // 0.8 Gb/s over a rail

/** Peak receive/transmit bytes/s of one interconnect interface over a recent window. */
export interface LinkTraffic {
  name: string;
  label: string;
  rx: number;
  tx: number;
}

export const railLabel = (n: Pick<NetIfInfo, 'name' | 'rail'>) => (n.rail ? `rail ${n.rail}` : n.name);

/** Per-rail traffic from the latest sample only (callers with a live window pass `linkTraffic` instead). */
function latestTraffic(s: Sample, rails: readonly NetIfInfo[]): LinkTraffic[] {
  return rails.flatMap((r) => {
    const n = s.net.find((x) => x.name === r.name);
    return n ? [{ name: r.name, label: railLabel(r), rx: n.rx_bps, tx: n.tx_bps }] : [];
  });
}

const gbps = (bytesPerS: number) => `${((bytesPerS * 8) / 1e9).toFixed(1)} Gb/s`;

function gpuWorkload(procs: readonly ProcSample[] | null | undefined): { verb: string; what: string; nodeMem: number } | null {
  const top = topGpuProcess(procs);
  if (!top) return null;
  const what = workloadName(top);
  const nodeMem = gpuProcesses(procs).filter((p) => workloadName(p) === what).reduce((sum, p) => sum + (p.gpu_mem ?? 0), 0);
  return { verb: isServing(top) ? 'serving' : 'running', what, nodeMem };
}

export function gpuMemoryHeld(node: string, procs: readonly ProcSample[] | null | undefined, live: boolean): string | null {
  const work = gpuWorkload(procs);
  if (!work?.nodeMem) return null;
  const mem = formatBytes(work.nodeMem);
  return live ? `${node} is ${work.verb} ${work.what}, which holds ${mem} of GPU memory.` : `When ${node} last reported, it was ${work.verb} ${work.what}, which held ${mem} of GPU memory.`;
}

function notReporting(node: string, what: string, last: string | null): Competition {
  const text = last ? `${node} is not reporting; ${last} when it last reported, so its current ${what} is unknown.` : `${node} is not reporting, so its current ${what} is unknown.`;
  return { node, busy: false, stale: true, text };
}

function cpuLoad(node: string, s: Sample, online: boolean): Competition {
  const pct = `${Math.round(s.cpu.util)}%`;
  if (!online) return notReporting(node, 'CPU load', `its CPUs were ${pct} busy`);
  const busy = s.cpu.util >= CPU_BUSY_PCT;
  return busy ? { node, busy, text: `${node} CPUs are ${pct} busy right now; ${consequence}.` } : { node, busy, text: `${node} CPUs are mostly idle (${pct}).` };
}

function chosenGpu(node: string, index: number, util: number | null, procs: readonly ProcSample[] | null | undefined, online: boolean): Competition {
  const pct = (v: number) => `${Math.round(v)}%`;
  if (!online) {
    const text = util === null ? `${node} is not reporting, so the current load of GPU ${index} is unknown.` : `${node} is not reporting; GPU ${index} was ${pct(util)} busy when it last reported, so its current load is unknown.`;
    return { node, busy: false, stale: true, text };
  }
  const which = `${node} GPU ${index}`;
  const busyAt = util !== null && util >= GPU_BUSY_PCT ? pct(util) : null;
  const work = gpuWorkload(procs);
  if (!work) return busyAt ? { node, busy: true, text: `${which} is ${busyAt} busy; ${consequence}.` } : { node, busy: false, text: `${which} is idle${util !== null ? ` (${pct(util)})` : ''}.` };
  const mem = work.nodeMem;
  const doing = `${node} is ${work.verb} ${work.what}${mem > 0 ? `, which holds ${formatBytes(mem)} of GPU memory` : ''}`;
  const oom = mem > 0 ? 'the run may run out of GPU memory' : null;
  if (busyAt) return { node, busy: true, text: `${which} is ${busyAt} busy while ${doing}; ${oom ? `results will be lower, the workload will slow down and ${oom}` : consequence}.` };
  return { node, busy: true, text: `${util !== null ? `${which} is ${pct(util)} busy, but ` : ''}${doing}; if it shares GPU ${index}, ${oom ?? consequence}.` };
}

/**
 * What a benchmark will compete with on each node, from the latest live samples. GPU-bound benches look at GPU
 * load and GPU processes; CPU, storage and interconnect benches at CPU, NVMe and interconnect load respectively. For the
 * interconnect, a GPU workload counts as busy on its own (a TP=2 model across the nodes uses the link in bursts), and
 * `linkTraffic` gives each rail's peak over a recent window rather than one instantaneous sample.
 */
export function competition(
  spec: Pick<BenchSpec, 'category' | 'impact'>,
  nodes: readonly string[],
  latest: (node: string) => Sample | null,
  interconnects: (node: string) => readonly NetIfInfo[] = () => [],
  linkTraffic?: (node: string, rails: readonly NetIfInfo[]) => LinkTraffic[],
  gpuIndex: GpuIndex = {},
  status: (node: string) => NodeStatus = () => 'online',
  byCpu: (node: string) => boolean = () => false,
): Competition[] {
  return nodes.map((node) => {
    const s = latest(node);
    if (!s) return { node, text: `${node} has not reported live data, so its current load is unknown.`, busy: false, stale: true };
    const online = status(node) === 'online';
    const chosen = gpuIndex[node];
    const gpu = gpuAt(s.gpu, chosen ?? 0);
    const util = gpu?.util ?? null;
    const work = gpuWorkload(s.procs);
    const pct = (v: number) => `${Math.round(v)}%`;
    switch (spec.category) {
      case 'cpu':
        return cpuLoad(node, s, online);
      case 'storage': {
        const disk = [...s.disk].sort((a, b) => b.busy_pct - a.busy_pct)[0];
        if (!online) return notReporting(node, 'storage load', disk ? `${disk.name} was ${pct(disk.busy_pct)} busy` : null);
        const busy = (disk?.busy_pct ?? 0) >= DISK_BUSY_PCT;
        return busy && disk
          ? { node, busy, text: `${node} ${disk.name} is ${pct(disk.busy_pct)} busy right now; ${consequence}.` }
          : { node, busy: false, text: `${node} storage is mostly idle.` };
      }
      case 'interconnect': {
        const rails = interconnects(node);
        const nic = nicNoun(nicModel(rails));
        const traffic = (linkTraffic ? linkTraffic(node, rails) : latestTraffic(s, rails)).filter((t) => t.rx + t.tx >= LINK_BUSY_BPS);
        const moving = traffic.map((t) => `${t.label} ${gbps(t.rx)} in / ${gbps(t.tx)} out`).join(', ');
        if (!online) return notReporting(node, `${nic} traffic`, traffic.length ? `its link carried ${moving}` : work ? `it was ${work.verb} ${work.what}` : 'its link was quiet');
        if (traffic.length) {
          const why = work ? ` (${work.verb} ${work.what})` : '';
          return { node, busy: true, text: `${node} ${nic} traffic${why}: ${moving}; ${consequence}.` };
        }
        if (work) return { node, busy: true, text: `${node} is ${work.verb} ${work.what}; a model spread over both nodes uses the ${nic} link, so ${consequence}.` };
        return { node, busy: false, text: `${node} ${nic} link is quiet.` };
      }
      default: {
        if (byCpu(node)) return cpuLoad(node, s, online);
        if (chosen !== undefined) return chosenGpu(node, chosen, util, s.procs, online);
        const at = util !== null ? ` at ${pct(util)} GPU` : '';
        if (!online) return notReporting(node, 'GPU load', work ? `it was ${work.verb} ${work.what}${at}` : util !== null ? `its GPU was ${pct(util)} busy` : null);
        const busy = (util ?? 0) >= GPU_BUSY_PCT || work !== null;
        if (!busy) return { node, busy, text: `${node} GPU is idle${util !== null ? ` (${pct(util)})` : ''}.` };
        return work
          ? { node, busy, text: `${node} is currently ${work.verb} ${work.what}${at}; ${consequence}.` }
          : { node, busy, text: `${node} GPU is ${pct(util ?? 0)} busy; ${consequence}.` };
      }
    }
  });
}

/** "Runs GPU matmul on spark1 and spark2 (source spark1, target spark2)." */
export function runSentence(spec: Pick<BenchSpec, 'name' | 'min_nodes'>, nodes: readonly string[], gpuIndex: GpuIndex = {}): string {
  const where = nodes.map((n) => (gpuIndex[n] === undefined ? n : `${n} GPU ${gpuIndex[n]}`));
  if (spec.min_nodes === 2 && where.length === 2) return `Runs ${spec.name} between ${where[0] ?? ''} (source) and ${where[1] ?? ''} (target).`;
  return `Runs ${spec.name} on ${listNodes(where)}.`;
}

export const cancelSentence = (nodes: readonly string[]) =>
  `Stops the benchmark on ${listNodes(nodes)} and removes its containers and temp files. Partial results are discarded.`;
