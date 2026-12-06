// Unified process tables shared by the Processes, GPU and Memory tabs.
import { Box, ChevronDown, ChevronRight, ChevronUp, ChevronsUpDown, Sparkles } from 'lucide-react';
import { Fragment, useId, useState, type ReactNode } from 'react';
import { Badge as DsBadge } from '../../../design/components/Badge';
import { Table, type Column } from '../../../design/components/Table';
import '../../../design/components/Table.css';
import { Tooltip } from '../../../design/components/Tooltip';
import { DASH, formatBytes } from '../../../lib/format';
import { memoryLayout } from '../../../lib/memoryLayout';
import type { NodeInfo, ProcSample } from '../../../lib/types';
import { useCluster } from '../../../store/cluster';
import { useLatest } from '../../../store/live';
import { RowsSkeleton } from '../../placeholders';
import { useNodeFreshness } from '../../shared/live';
import { CannotTellGpuProcesses, useGpuProcessesGap } from './gpuProcesses';
import { nextSort, shortCmd, sortProcs, type ProcSort, type ProcSortId } from './procs';
import { procs as selectProcs } from './selectors';

/** Single canonical predicate for "on the GPU" across Processes, GPU tab, and Memory tab: holding GPU memory (> 0). */
export const isGpuProc = (p: ProcSample): boolean => p.gpu_mem != null && p.gpu_mem > 0;

/** Processes using the GPU, in list order. */
export const gpuProcs = (list: readonly ProcSample[]) => list.filter(isGpuProc);

/** Top memory consumers, largest first, at most `n`: resident set plus GPU allocations where the GPU keeps its
 *  memory in system RAM (unified memory), else resident set only. */
export function topMemoryProcs(list: readonly ProcSample[], sharesRam: boolean, n = 10): ProcSample[] {
  const size = (p: ProcSample) => p.rss + (sharesRam ? (p.gpu_mem ?? 0) : 0);
  return [...list].sort((a, b) => size(b) - size(a)).slice(0, n);
}

// ------------------------------------------------------------------ shared expandable process table

interface Col {
  id: ProcSortId;
  header: string;
  end?: boolean;
  width?: string;
}

const COLS: readonly Col[] = [
  { id: 'name', header: 'Process' },
  { id: 'container', header: 'Container', width: '9.5rem' },
  { id: 'model', header: 'Model', width: '14rem' },
  { id: 'gpu_mem', header: 'GPU memory', end: true, width: '8rem' },
  { id: 'gpu_util', header: 'GPU util', end: true, width: '6rem' },
  { id: 'cpu_pct', header: 'CPU cores', end: true, width: '6rem' },
  { id: 'rss', header: 'Memory (RSS)', end: true, width: '7.5rem' },
];

export interface ProcessTableProps {
  rows: readonly ProcSample[];
  sort: ProcSort;
  onSort: (s: ProcSort) => void;
  /** The node, for the GPU-memory share bar: drawn only where the GPU keeps its memory in system RAM. */
  info: NodeInfo | null | undefined;
  /** Shown in place of the body when there are no rows. */
  empty?: ReactNode;
}

/** Sortable process table with expandable rows (full command line, PID, user). Sorting is controlled by the parent. */
export function ProcessTable({ rows, sort, onSort, info, empty }: ProcessTableProps) {
  const tableId = useId();
  const memTotal = info && memoryLayout(info).sharesRam ? info.mem_total : null;
  const [open, setOpen] = useState<ReadonlySet<number>>(() => new Set());
  const toggle = (pid: number) => {
    setOpen((s) => {
      const n = new Set(s);
      if (!n.delete(pid)) n.add(pid);
      return n;
    });
  };

  return (
    <div className="table-wrap">
      <table className="table procs-table">
        <caption className="visually-hidden">Top processes by resource use. Column headers sort the table; each row expands to show its full command line.</caption>
        <thead>
          <tr>
            {COLS.map((c) => {
              const active = sort.id === c.id;
              const Icon = active ? (sort.dir === 'asc' ? ChevronUp : ChevronDown) : ChevronsUpDown;
              return (
                <th key={c.id} scope="col" aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'} className={c.end ? 'is-end' : undefined} style={{ width: c.width }}>
                  <button type="button" className={`table__sort${active ? ' is-active' : ''}`} onClick={() => { onSort(nextSort(sort, c.id)); }}>
                    <span>{c.header}</span>
                    <Icon aria-hidden="true" />
                  </button>
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 && empty ? (
            <tr>
              <td colSpan={COLS.length} className="table__empty">{empty}</td>
            </tr>
          ) : (
            rows.map((p) => {
              const isOpen = open.has(p.pid);
              const detailId = `${tableId}-detail-${p.pid}`;
              return (
                <Fragment key={p.pid}>
                  <tr className={isOpen ? 'procs__row--open' : undefined}>
                    <td className="procs__proc-cell">
                      <div className="procs__name-cell">
                        <button
                          type="button"
                          className="procs__toggle"
                          aria-expanded={isOpen}
                          aria-controls={isOpen ? detailId : undefined}
                          aria-label={`${isOpen ? 'Hide' : 'Show'} details for ${p.name} (PID ${p.pid})`}
                          onClick={() => { toggle(p.pid); }}
                        >
                          <ChevronRight aria-hidden="true" />
                        </button>
                        <div className="procs__name">
                          <span className="procs__proc">
                            {p.name}
                            <span className="procs__pid num">{p.pid}</span>
                          </span>
                          <span className="procs__cmd" title={p.cmdline}>{shortCmd(p.cmdline)}</span>
                        </div>
                      </div>
                    </td>
                    <td data-label="Container">{p.container ? <Badge icon={<Box />} text={p.container} label="Container" /> : <span className="procs__none">{DASH}</span>}</td>
                    <td data-label="Model">{p.model ? <Badge icon={<Sparkles />} text={p.model} label="Model" model /> : <span className="procs__none">{DASH}</span>}</td>
                    <td data-label="GPU memory" className="is-end"><GpuMem bytes={p.gpu_mem} total={memTotal} /></td>
                    <td data-label="GPU util" className="is-end num"><GpuUtil p={p} /></td>
                    <td data-label="CPU cores" className="is-end num"><CpuCores pct={p.cpu_pct} /></td>
                    <td data-label="Memory (RSS)" className="is-end num">{formatBytes(p.rss)}</td>
                  </tr>
                  {isOpen ? (
                    <tr className="procs__detail procs__row--open" id={detailId}>
                      <td colSpan={COLS.length} className="procs__detail-cell">
                        <dl>
                          <dt>Command line</dt>
                          <dd><code>{p.cmdline || DASH}</code></dd>
                          <dt>PID</dt>
                          <dd className="num">{p.pid}</dd>
                          <dt>User</dt>
                          <dd>{p.user ?? DASH}</dd>
                          {p.container ? (<><dt>Container</dt><dd>{p.container}</dd></>) : null}
                          {p.model ? (<><dt>Model</dt><dd>{p.model}</dd></>) : null}
                        </dl>
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              );
            })
          )}
        </tbody>
      </table>
    </div>
  );
}

/** Container / model chip: the same look wherever a process row appears (Processes, GPU and Memory tabs). */
export function Badge({ icon, text, label, model }: { icon: ReactNode; text: string; label: string; model?: boolean }) {
  return (
    <DsBadge
      tone={model ? 'accent' : 'neutral'}
      size="sm"
      className={`procs__badge${model ? ' procs__badge--model' : ''}`}
      title={`${label}: ${text}`}
    >
      <span aria-hidden="true" style={{ display: 'contents' }}>{icon}</span>
      <span className="visually-hidden">{label}: </span>
      <span>{text}</span>
    </DsBadge>
  );
}

function GpuMem({ bytes, total }: { bytes: number | null; total: number | null }) {
  if (bytes == null) return <span className="procs__none">{DASH}</span>;
  const share = total ? Math.min(1, bytes / total) : null;
  return (
    <span className="procs__mem">
      <span className="num">{formatBytes(bytes)}</span>
      {share !== null ? (
        <span className="procs__bar" aria-hidden="true">
          <span style={{ width: `${Math.max(2, share * 100)}%` }} />
        </span>
      ) : null}
    </span>
  );
}

function CpuCores({ pct }: { pct: number | null }) {
  if (pct == null) {
    return (
      <Tooltip content="No reading yet: CPU use is measured between two process refreshes, so a new process shows it from the next one." placement="top">
        <button type="button" className="procs__na" aria-label="No CPU reading yet for this process">{DASH}</button>
      </Tooltip>
    );
  }
  const cores = pct / 100;
  return <>{cores.toFixed(cores < 10 ? 2 : 1)}</>;
}

function GpuUtil({ p }: { p: ProcSample }) {
  if (p.gpu_util != null) return <>{p.gpu_util.toFixed(0)}%</>;
  if (p.gpu_mem == null) return <span className="procs__none">{DASH}</span>;
  return (
    <Tooltip content="Not reported: the driver returned no utilisation samples for this process. Its GPU memory is still counted." placement="top">
      <button type="button" className="procs__na" aria-label="GPU utilisation not reported for this process">{DASH}</button>
    </Tooltip>
  );
}

// ------------------------------------------------------------------ GPU / Memory embedded table

const dash = (
  <span className="nproc__none">
    <span aria-hidden="true">{DASH}</span>
    <span className="visually-hidden">none</span>
  </span>
);

const nameCol: Column<ProcSample> = {
  id: 'name',
  header: 'Process',
  sortValue: (p) => p.name.toLowerCase(),
  render: (p) => (
    <span className="procs__name">
      <span className="procs__proc">
        {p.name}
        <span className="procs__pid num">{p.pid}</span>
      </span>
      <span className="procs__cmd" title={p.cmdline}>{shortCmd(p.cmdline)}</span>
    </span>
  ),
};
const modelCol: Column<ProcSample> = {
  id: 'model',
  header: 'Model',
  sortValue: (p) => p.model?.toLowerCase() ?? null,
  render: (p) => (p.model ? <Badge icon={<Sparkles />} text={p.model} label="Model" model /> : dash),
};
const containerCol: Column<ProcSample> = {
  id: 'container',
  header: 'Container',
  sortValue: (p) => p.container?.toLowerCase() ?? null,
  render: (p) => (p.container ? <Badge icon={<Box />} text={p.container} label="Container" /> : dash),
};
const gpuMemCol: Column<ProcSample> = {
  id: 'gpu_mem',
  header: 'GPU memory',
  align: 'end',
  sortValue: (p) => p.gpu_mem,
  render: (p) => (p.gpu_mem == null ? dash : formatBytes(p.gpu_mem)),
};
const rssCol: Column<ProcSample> = {
  id: 'rss',
  header: 'Resident (RSS)',
  align: 'end',
  sortValue: (p) => p.rss,
  render: (p) => formatBytes(p.rss),
};
const totalCol: Column<ProcSample> = {
  id: 'total',
  header: 'Total',
  align: 'end',
  sortValue: (p) => p.rss + (p.gpu_mem ?? 0),
  render: (p) => <strong>{formatBytes(p.rss + (p.gpu_mem ?? 0))}</strong>,
};

const MEM_COLUMNS = [nameCol, containerCol, modelCol, totalCol, gpuMemCol, rssCol];
const SYSTEM_COLUMNS = [nameCol, containerCol, modelCol, rssCol, gpuMemCol];

export function ProcTable({ nodeId, mode }: { nodeId: string; mode: 'gpu' | 'memory' }) {
  const list = useLatest(nodeId, selectProcs);
  const { stale } = useNodeFreshness(nodeId);
  const info = useCluster((s) => s.nodes[nodeId]?.info);
  const [sort, setSort] = useState<ProcSort>({ id: 'gpu_mem', dir: 'desc' });
  const { gap, from } = useGpuProcessesGap(nodeId);
  if (!list) {
    return stale ? <p className="nmuted ntable-pad">No process list was received before {nodeId} stopped reporting.</p> : <div className="ntable-pad"><RowsSkeleton rows={4} /></div>;
  }
  if (mode === 'gpu') {
    return (
      <div className={stale ? 'is-stale' : undefined}>
        <ProcessTable
          rows={sortProcs(gpuProcs(list), sort)}
          sort={sort}
          onSort={setSort}
          info={info}
          empty={<span className="nmuted">{gap ? <CannotTellGpuProcesses nodeId={nodeId} gap={gap} /> : `No processes are using the GPU right now${from ? ` (${from})` : ''}.`}</span>}
        />
      </div>
    );
  }
  const { sharesRam } = memoryLayout(info);
  const rows = topMemoryProcs(list, sharesRam);
  return (
    <div className={stale ? 'is-stale' : undefined}>
      <Table
        caption={`Top memory consumers on ${nodeId}`}
        columns={sharesRam ? MEM_COLUMNS : SYSTEM_COLUMNS}
        rows={rows}
        rowKey={(p) => p.pid}
        initialSort={{ id: sharesRam ? 'total' : 'rss', dir: 'desc' }}
        empty="No processes reported."
      />
    </div>
  );
}
